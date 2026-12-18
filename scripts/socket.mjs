import { MODULE_ID, SOCKET } from "./constants.mjs";
import { getShopConfig, getVisit, isShop, replaceShopKey, shopName } from "./shop-data.mjs";
import { actorWealthCp, addCp, deductCp, formatCp, unitPriceCp } from "./pricing.mjs";

const pending = new Map();
const TIMEOUT_MS = 20000;
/** How old a haggle roll's chat message may be when the GM client reads it. */
const HAGGLE_ROLL_MAX_AGE_MS = 5 * 60 * 1000;
/** Chat messages whose roll already bought a haggle result (GM client). */
const usedHaggleRolls = new Set();
/** Per-key promise chains so two requests touching the same shop or purse never interleave (GM client). */
const queues = new Map();

/* -------------------------------------------- */
/*  Wiring                                      */
/* -------------------------------------------- */

/** Flag on a player's own User document that carries their request to the GM. */
const REQUEST_FLAG = "request";
/** Request ids the GM client has already run (the hook can repeat an id when other flags change). */
const handled = new Set();

export function registerSocket() {
  game.socket.on(SOCKET, onSocketMessage);
  Hooks.on("updateUser", onUserRequest);
}

/**
 * A player asks the GM to act by writing the request onto their own User document. The server only lets
 * a player change their own User, and it names the writer in this hook, so the GM client knows for certain
 * who is asking. (A socket message cannot give that: its payload is whatever the sending client wrote.)
 */
async function onUserRequest(user, changes, options, updaterId) {
  if ( game.user !== game.users.activeGM ) return;
  // The request is stored as one JSON string, so each new one replaces the last whole and arrives whole here.
  const raw = changes?.flags?.[MODULE_ID]?.[REQUEST_FLAG];
  if ( typeof raw !== "string" ) return;
  let req;
  try { req = JSON.parse(raw); } catch { return; }
  if ( !req || (typeof req.id !== "string") || (typeof req.action !== "string") ) return;
  if ( updaterId !== user.id ) return;   // written by someone else (a GM editing the user): not that player's request
  if ( handled.has(req.id) ) return;
  handled.add(req.id);
  if ( handled.size > 500 ) handled.delete(handled.values().next().value);
  const result = await execute(req.action, req.data, user.id);
  game.socket.emit(SOCKET, { type: "response", id: req.id, userId: user.id, result });
}

function onSocketMessage(msg) {
  switch ( msg?.type ) {
    case "response": {
      if ( msg.userId !== game.user.id ) return;
      const entry = pending.get(msg.id);
      if ( !entry ) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      entry.resolve(msg.result);
      break;
    }
    case "showShop": {
      if ( msg.userIds?.length && !msg.userIds.includes(game.user.id) ) return;
      if ( game.user.isGM ) return;
      const actor = game.actors.get(msg.actorId);
      if ( actor ) game.modules.get(MODULE_ID).api.openShop(actor);
      break;
    }
  }
}

/** Ask the active GM to run an action. GMs run it locally. Resolves to `{ ok, error?, ...data }`. */
export async function requestGM(action, data) {
  if ( game.user.isGM ) return execute(action, data, game.user.id);
  if ( !game.users.activeGM ) return { ok: false, error: game.i18n.localize("QUICKSHOP.Error.NoGM") };
  const id = foundry.utils.randomID();
  const answer = new Promise(resolve => {
    const timer = setTimeout(() => {
      pending.delete(id);
      resolve({ ok: false, error: game.i18n.localize("QUICKSHOP.Error.Timeout") });
    }, TIMEOUT_MS);
    pending.set(id, { resolve, timer });
  });
  try {
    await game.user.setFlag(MODULE_ID, REQUEST_FLAG, JSON.stringify({ id, action, data }));
  } catch ( err ) {
    const entry = pending.get(id);
    if ( entry ) { clearTimeout(entry.timer); pending.delete(id); }
    console.error(`${MODULE_ID} | could not send the request to the GM`, err);
    return { ok: false, error: err.message };
  }
  return answer;
}

/** Push the shop window to players. Empty `userIds` means everyone. */
export function showShopToPlayers(actor, userIds = []) {
  game.socket.emit(SOCKET, { type: "showShop", actorId: actor.id, userIds });
}

/* -------------------------------------------- */
/*  GM-side handlers                            */
/* -------------------------------------------- */

/** Run `fn` after everything already queued under `key` has finished, whether it succeeded or not. */
function enqueue(key, fn) {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if ( queues.get(key) === tail ) queues.delete(key); });
  return run;
}

async function execute(action, data, userId) {
  try {
    data ??= {};
    switch ( action ) {
      // One purchase at a time per shop (stock) and per buyer (purse); the order shop → buyer is fixed, so no deadlock.
      case "buy": return await enqueue(`shop.${data.shopId}`, () => enqueue(`buyer.${data.buyerId}`, () => handleBuy(data, userId)));
      case "haggle": return await enqueue(`shop.${data.shopId}`, () => handleHaggle(data, userId));
      default: return { ok: false, error: `Unknown action ${action}` };
    }
  } catch ( err ) {
    console.error(`${MODULE_ID} | ${action} failed`, err);
    return { ok: false, error: err.message };
  }
}

function resolveParties(data, userId) {
  const shop = game.actors.get(data.shopId);
  const buyer = game.actors.get(data.buyerId);
  const user = game.users.get(userId);
  if ( !shop || !isShop(shop) ) throw new Error(game.i18n.localize("QUICKSHOP.Error.NoShop"));
  if ( !buyer ) throw new Error(game.i18n.localize("QUICKSHOP.Error.NoBuyer"));
  if ( !user || (!user.isGM && !buyer.testUserPermission(user, "OWNER")) ) {
    throw new Error(game.i18n.localize("QUICKSHOP.Error.NotOwner"));
  }
  const config = getShopConfig(shop);
  if ( !config.open && !user.isGM ) throw new Error(game.i18n.localize("QUICKSHOP.Error.Closed"));
  return { shop, buyer, user, config };
}

/** Whether a stack the buyer already carries is the same thing as the item being bought. */
function sameStack(owned, item) {
  if ( (owned.type !== item.type) || (owned.name !== item.name) || owned.system.container ) return false;
  const a = owned.system.price ?? {};
  const b = item.system.price ?? {};
  if ( (a.value !== b.value) || ((a.denomination ?? "") !== (b.denomination ?? "")) ) return false;
  if ( (owned.system.rarity ?? "") !== (item.system.rarity ?? "") ) return false;
  return (owned.system.identifier ?? "") === (item.system.identifier ?? "");
}

async function handleBuy(data, userId) {
  const { shop, buyer, config } = resolveParties(data, userId);
  const item = shop.items.get(data.itemId);
  if ( !item ) throw new Error(game.i18n.localize("QUICKSHOP.Error.NoItem"));

  const quantity = Math.max(1, Math.floor(Number(data.quantity) || 1));
  const available = item.system.quantity ?? 1;
  if ( !config.unlimited && (quantity > available) ) {
    throw new Error(game.i18n.format("QUICKSHOP.Error.NotEnoughStock", { name: item.name, available }));
  }

  const visit = getVisit(config, buyer.id);
  const unit = unitPriceCp(item, config, visit);
  const total = unit * quantity;
  if ( actorWealthCp(buyer) < total ) {
    throw new Error(game.i18n.format("QUICKSHOP.Error.InsufficientFunds", { name: buyer.name }));
  }

  // Take the money first, then hand over the goods. If the goods cannot be handed over, give the money back.
  const shopWealthBefore = actorWealthCp(shop);
  await deductCp(buyer, total);
  try {
    await addCp(shop, total);

    const existing = (item.type !== "container") ? buyer.items.find(i => sameStack(i, item)) : null;
    if ( existing ) {
      await existing.update({ "system.quantity": (existing.system.quantity ?? 0) + quantity });
    } else {
      const itemData = item.toObject();
      delete itemData._id;
      delete itemData.folder;
      delete itemData.sort;
      foundry.utils.setProperty(itemData, "system.quantity", quantity);
      foundry.utils.setProperty(itemData, "system.container", null);
      if ( "equipped" in (itemData.system ?? {}) ) itemData.system.equipped = false;
      if ( "attuned" in (itemData.system ?? {}) ) itemData.system.attuned = false;
      const created = await Item.implementation.create(itemData, { parent: buyer });
      if ( !created ) throw new Error(game.i18n.localize("QUICKSHOP.Error.Unknown"));
    }
  } catch ( err ) {
    console.error(`${MODULE_ID} | purchase failed after payment; refunding ${buyer.name}`, err);
    try {
      await addCp(buyer, total);
      const gained = actorWealthCp(shop) - shopWealthBefore;
      if ( gained > 0 ) await deductCp(shop, Math.min(gained, total));
    } catch ( refundErr ) {
      console.error(`${MODULE_ID} | refund of ${formatCp(total)} to ${buyer.name} failed`, refundErr);
    }
    throw err;
  }

  // The buyer has paid and holds the goods; a stock update that fails now must not undo the sale.
  if ( !config.unlimited ) {
    try {
      const remaining = available - quantity;
      if ( remaining <= 0 ) await item.delete();
      else await item.update({ "system.quantity": remaining });
    } catch ( err ) {
      console.error(`${MODULE_ID} | could not reduce the stock of ${item.name} in ${shop.name}`, err);
    }
  }

  await ChatMessage.implementation.create({
    speaker: ChatMessage.implementation.getSpeaker({ actor: buyer }),
    content: `<div class="quick-shop-chat">
      <img src="${item.img}" alt="${foundry.utils.escapeHTML(item.name)}">
      <p>${game.i18n.format("QUICKSHOP.Chat.Bought", {
        buyer: foundry.utils.escapeHTML(buyer.name),
        quantity,
        item: foundry.utils.escapeHTML(item.name),
        shop: foundry.utils.escapeHTML(shopName(shop)),
        price: formatCp(total)
      })}</p>
    </div>`
  });

  return { ok: true, totalCp: total, item: item.name, quantity };
}

/**
 * Read a player's haggle roll from the chat message their client created, instead of trusting numbers
 * sent over the socket. The message must be theirs, for this buyer, recent, a roll of the chosen skill
 * where the system records that, and not used for a haggle before.
 */
async function readHaggleRoll(data, user, buyer, shop) {
  const invalid = () => new Error(game.i18n.localize("QUICKSHOP.Error.HaggleRoll"));
  if ( typeof data.messageId !== "string" ) throw invalid();
  let message = game.messages.get(data.messageId);
  // The roll's chat message and this request travel separately; give the message a moment to arrive.
  for ( let i = 0; !message && (i < 10); i++ ) {
    await new Promise(resolve => setTimeout(resolve, 150));
    message = game.messages.get(data.messageId);
  }
  if ( !message ) throw invalid();
  const author = message.author ?? message.user;
  if ( (author?.id ?? author) !== user.id ) throw invalid();
  if ( message.speaker?.actor !== buyer.id ) throw invalid();
  if ( usedHaggleRolls.has(message.id) || message.getFlag(MODULE_ID, "haggleUsed") ) throw invalid();
  if ( (Date.now() - (Number(message.timestamp) || 0)) > HAGGLE_ROLL_MAX_AGE_MS ) throw invalid();
  const marked = message.getFlag(MODULE_ID, "haggle");
  if ( marked?.shopId && (marked.shopId !== shop.id) ) throw invalid();
  // dnd5e records what was rolled on the message; where it does, it must be the skill being haggled with.
  const info = message.flags?.dnd5e?.roll;
  if ( (typeof info?.type === "string") && (info.type !== "skill") ) throw invalid();
  if ( (typeof info?.skillId === "string") && (info.skillId !== data.skill) ) throw invalid();
  const roll = message.rolls?.[0];
  if ( !roll || !Number.isFinite(roll.total) ) throw invalid();

  const d20 = roll.dice?.find(d => d.faces === 20);
  const natural = d20?.total ?? d20?.results?.find(r => r.active)?.result;
  usedHaggleRolls.add(message.id);
  // Remember it on the message too, so the roll stays spent after the GM reloads.
  message.setFlag(MODULE_ID, "haggleUsed", true).catch(() => {});
  return { total: roll.total, isCritical: natural === 20, isFumble: natural === 1 };
}

async function handleHaggle(data, userId) {
  const { shop, buyer, user, config } = resolveParties(data, userId);
  const haggle = config.haggle;
  if ( !haggle.enabled ) throw new Error(game.i18n.localize("QUICKSHOP.Error.HaggleDisabled"));
  const prior = getVisit(config, buyer.id);
  if ( prior?.rolled && haggle.oncePerVisit ) throw new Error(game.i18n.localize("QUICKSHOP.Error.AlreadyHaggled"));
  if ( !haggle.skills.includes(data.skill) ) throw new Error(game.i18n.localize("QUICKSHOP.Error.SkillNotAllowed"));

  // A GM (their own window, or the Claude Code bridge recording a roll made elsewhere) is taken at their word.
  // A player's numbers are read from the roll in chat.
  const rolled = (user.isGM && (typeof data.messageId !== "string"))
    ? { total: Number(data.total) || 0, isCritical: !!data.isCritical, isFumble: !!data.isFumble }
    : await readHaggleRoll(data, user, buyer, shop);

  const total = rolled.total;
  const dc = Number(haggle.dc) || 10;
  let modifier = 0;
  let outcome;
  if ( rolled.isCritical ) {
    modifier = Number(haggle.discount) + Number(haggle.critBonus);
    outcome = "Critical";
  } else if ( total >= dc ) {
    modifier = Number(haggle.discount);
    outcome = "Success";
  } else if ( rolled.isFumble || (total <= dc - 5) ) {
    modifier = -Number(haggle.failPenalty);
    outcome = "BadFailure";
  } else {
    modifier = 0;
    outcome = "Failure";
  }
  modifier = Math.clamp ? Math.clamp(modifier, -100, 90) : Math.min(90, Math.max(-100, modifier));

  const visits = foundry.utils.deepClone(config.visits ?? {});
  visits[buyer.id] = { rolled: true, modifier, total, skill: data.skill, outcome, at: Date.now() };
  await replaceShopKey(shop, "visits", visits);

  const skillLabel = CONFIG.DND5E.skills[data.skill]?.label ?? data.skill;
  await ChatMessage.implementation.create({
    speaker: ChatMessage.implementation.getSpeaker({ actor: buyer }),
    content: `<div class="quick-shop-chat"><p>${game.i18n.format(`QUICKSHOP.Chat.Haggle${outcome}`, {
      buyer: foundry.utils.escapeHTML(buyer.name),
      shop: foundry.utils.escapeHTML(shopName(shop)),
      skill: skillLabel,
      total,
      dc,
      percent: Math.abs(modifier)
    })}</p></div>`
  });

  return { ok: true, modifier, outcome };
}
