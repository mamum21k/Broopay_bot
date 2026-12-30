import { Telegraf, Markup } from 'telegraf';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { ethers } from 'ethers';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
const als = new AsyncLocalStorage();
// বাটনে রঙ (Bot API 9.4+): সবুজ = মূল কাজ, লাল = বন্ধ/বাতিল, নীল = নেভিগেশন। পুরনো টেলিগ্রামে সাধারণ বাটনই দেখায়। বন্ধ করতে .env এ BUTTON_STYLE=0
if (process.env.BUTTON_STYLE !== '0') try {
  const origCb = Markup.button.callback;
  Markup.button.callback = (text, data, hide) => {
    const b = origCb(text, data, hide), t = String(text);
    if (t.includes('New offer alerts')) {}   // হালকা লাল: সাধারণ বাটন + 🔴
    else if (/^(⚡|🚀|✅|🟢|📤|🆕)/u.test(t)) b.style = 'success';
    else if (/^(❌|🗑|🔌|⛔|🔕)/u.test(t)) b.style = 'danger';
    else if (/^(⬅️|🔄|🔁|🔗|👛)/u.test(t)) b.style = 'primary';
    return b;
  };
} catch (e) { console.error('button style off:', e.message); }
// ===== অফার অ্যাডমিন সিস্টেম (আগে offerAdmin.js ছিল; নামের সংঘর্ষ এড়াতে আলাদা স্কোপে) =====
const { liveHub, installOfferAdmin } = (() => {
// offerAdmin.js — মালিকের জন্য অফার বিশ্লেষণ + প্রিভিউ + লাইভ করার সিস্টেম
// ব্যবহার: /addoffer <লিঙ্ক | কন্ট্রাক্ট অ্যাড্রেস | প্রম্পট> (অথবা কোনো মেসেজে রিপ্লাই দিয়ে /addoffer)

const ADDR_RE = /0x[a-fA-F0-9]{40}(?![a-fA-F0-9])/g;
const FACTORY = '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73';
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';
const USDT = '0x55d398326f99059fF775485246999027B3197955';
const ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E';
const ZERO = ethers.ZeroAddress;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const fnum = (n, dp = 6) => Number(n).toLocaleString('en-US', { maximumFractionDigits: Math.abs(n) >= 100 ? 2 : dp });
const trim = (s, n) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);

// ============ লাইভ পুল টিকার (সব ইউজারের জন্য) ============
// নিয়ম: ইউজার যেকোনো বাটন/মেসেজ পাঠালেই টিকার থামে (নইলে পুরনো স্ক্রিন নতুন স্ক্রিনের ওপর লেখা হয়ে যেত)।
// টেলিগ্রাম লিমিট বাঁচাতে: পুল ২.৫ সেকেন্ডে একবারই পড়া হয় (সবার জন্য শেয়ার), এডিট সর্বোচ্চ ~১৪/সেকেন্ড।
const liveHub = (() => {
  const active = new Map();      // uid -> stop()
  const MAX_ACTIVE = 300;
  const jobs = []; let timer = null;
  const pump = () => {
    if (timer) return;
    timer = setInterval(() => {
      const j = jobs.shift();
      if (!j) { clearInterval(timer); timer = null; return; }
      j().catch(() => {});
    }, 70);
    timer.unref?.();
  };
  const enqueue = fn => { jobs.push(fn); pump(); };
  const stop = u => { const s = active.get(String(u)); if (s) s(); };
  const middleware = async (ctx, next) => { if (ctx.from?.id) stop(ctx.from.id); return next(); };
  const line = (pool, prev, live) => {
    if (!pool) return '';
    let s = `📊 ${pool.label}: ${fnum(pool.value, 4)}${pool.unit ? ' ' + pool.unit : ''}`;
    if (prev != null && prev !== pool.value) s += `  ${pool.value < prev ? '🔻' : '🔺'} ${fnum(Math.abs(pool.value - prev), 4)}`;
    return s + (live ? '  🔴 Live' : '');
  };
  function start(ctx, msg, o, lines, idx, kb, pool0, h) {
    const u = String(ctx.from?.id ?? ctx.chat.id); stop(u);
    if (!pool0 || !msg?.message_id || active.size >= MAX_ACTIVE) return;
    const chatId = ctx.chat.id; let last = pool0.value, ticks = 0, done = false;
    const edit = async (txt) => {
      try { await ctx.telegram.editMessageText(chatId, msg.message_id, undefined, h.sanitize(txt), kb); }
      catch (e) { if (/not found|can't be edited|message to edit/i.test(e.message)) finish(false); }
    };
    const render = (p, prev, live) => { const L = [...lines]; L[idx] = line(p, prev, live); return L.join('\n'); };
    const finish = (final = true) => {
      if (done) return; done = true; clearInterval(iv); active.delete(u);
      if (final) enqueue(() => edit(render({ ...pool0, value: last }, null, false) + '\n⏸ Tap Refresh for live numbers'));
    };
    const iv = setInterval(async () => {
      if (done) return;
      if (++ticks > 30) return finish(true);                  // ২ মিনিট পর থামে
      const p = await h.readPool(o).catch(() => null);
      if (!p || p.value === last) return;
      const prev = last; last = p.value;
      enqueue(() => edit(render(p, prev, true)));
    }, 4000);
    iv.unref?.();
    active.set(u, () => finish(false));
  }
  return { middleware, start, stop, line };
})();

// ============ মূল ইনস্টলার ============
function installOfferAdmin(d) {
  const { bot, Markup, provider, OWNER_ID, DATA, humanError, BONUS_USD, OWNER_REFERRER, db,
    ownerWallet, saleIface, YIBIN_DEFAULT, BUFFER_USD = 0.10, sanitize = x => x, isMenuText = () => false,
    getAdminWallet = () => d.OWNER_REFERRER, setAdminWallet = () => {}, readAdmin = () => ({}), writeAdmin = () => {} } = d;
  const OFFERS_FILE = process.env.DATA_DIR ? path.join(process.env.DATA_DIR,'offers.json') : path.resolve('offers.json'); try{if(process.env.DATA_DIR&&!fs.existsSync(OFFERS_FILE)&&fs.existsSync('offers.json')){fs.mkdirSync(process.env.DATA_DIR,{recursive:true});fs.copyFileSync('offers.json',OFFERS_FILE)}}catch{}; const CONFIG_FILE = path.resolve('config.json');
  const isOwner = ctx => String(ctx.from?.id) === String(OWNER_ID) && ctx.chat?.type === 'private';

  // ---- ফাইল ----
  const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } };
  function writeJson(f, data) {            // আগে tmp-তে লিখে rename: মাঝপথে ক্র্যাশ করলেও ফাইল নষ্ট হয় না
    if (fs.existsSync(f)) try { fs.copyFileSync(f, f + '.bak'); } catch {}
    const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data, null, 2)); fs.renameSync(tmp, f);
  }
  const allOffers = () => { const x = readJson(OFFERS_FILE, []); return Array.isArray(x) ? x : []; };

  // ---- চেইন হেল্পার ----
  const probeIface = new ethers.Interface([
    'function quotePhase2() view returns (uint256)', 'function phase2MintedBy(address) view returns (uint256)',
    'function symbol() view returns (string)', 'function name() view returns (string)',
    'function decimals() view returns (uint8)', 'function totalSupply() view returns (uint256)',
    'function token() view returns (address)', 'function saleToken() view returns (address)',
    'function balanceOf(address) view returns (uint256)',
  ]);
  const pairIface = new ethers.Interface(['function getReserves() view returns (uint112,uint112,uint32)', 'function token0() view returns (address)']);
  const factoryIface = new ethers.Interface(['function getPair(address,address) view returns (address)']);
  const routerIface = new ethers.Interface(['function getAmountsOut(uint256,address[]) view returns (uint256[])']);
  const viewCall = async (to, iface, fn, args = []) => {
    try { const out = await provider.call({ to, data: iface.encodeFunctionData(fn, args) }); return iface.decodeFunctionResult(fn, out); }
    catch { return undefined; }
  };
  const v0 = async (...a) => (await viewCall(...a))?.[0];
  const bnbUsd = async () => { const r = await v0(ROUTER, routerIface, 'getAmountsOut', [ethers.parseEther('1'), [WBNB, USDT]]); return r ? Number(ethers.formatEther(r[r.length - 1])) : 0; };

  // ---- ওয়েব ----
  async function fetchText(url, max = 1_500_000) {
    if (!/^https?:\/\//i.test(url)) throw new Error('bad url');
    const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'Mozilla/5.0' } });
    const t = await r.text(); return { ok: r.ok, text: t.slice(0, max) };
  }
  const cfgCache = new Map();
  async function cfgFetch(api) {
    const c = cfgCache.get(api); if (c && Date.now() - c.at < 2000) return c.v;
    const r = await fetch(`${api}/config`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error('config ' + r.status);
    const v = await r.json(); cfgCache.set(api, { v, at: Date.now() }); return v;
  }
  async function harvestUrl(u) {
    const out = { addrs: [], api: null, cfg: null, title: '', preflight: null };
    const url = new URL(u); const base = u.split('#')[0].split('?')[0].replace(/\/+$/, '');
    try {
      const { text } = await fetchText(u);
      out.title = trim(/<title[^>]*>([^<]{1,100})/i.exec(text)?.[1] || '', 80);
      out.addrs.push(...(text.match(ADDR_RE) || []));
      const srcs = [...text.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map(m => { try { return new URL(m[1], u).href; } catch { return null; } })
        .filter(x => x && new URL(x).origin === url.origin).slice(0, 6);
      if (/\/api\/preflight/.test(text)) out.preflight = url.origin + '/api/preflight';
      await Promise.all(srcs.map(async s => { try { const t = (await fetchText(s, 800_000)).text; out.addrs.push(...(t.match(ADDR_RE) || []));
        if (/\/api\/preflight/.test(t)) out.preflight = url.origin + '/api/preflight'; } catch {} }));
    } catch {}
    const hashId=(url.hash||'').replace('#','').trim();
    for (const api of [...new Set([...(hashId?[url.origin+'/x/'+hashId+'/api']:[]), base + '/api', url.origin + '/api', base.replace(/\/[^/]*$/, '') + '/api'])]) {
      try { const cfg = await cfgFetch(api); if (cfg && typeof cfg === 'object') { out.api = api; out.cfg = cfg; out.addrs.push(...(JSON.stringify(cfg).match(ADDR_RE) || [])); break; } } catch {}
    }
    return out;
  }

  // ---- কন্ট্রাক্ট প্রোব ----
  async function probe(addr) {
    const code = await provider.getCode(addr).catch(() => '0x');
    if (!code || code === '0x') return null;
    const [quote, symbol, decimals, supply, tok, tok2] = await Promise.all([
      v0(addr, probeIface, 'quotePhase2'), v0(addr, probeIface, 'symbol'), v0(addr, probeIface, 'decimals'),
      v0(addr, probeIface, 'totalSupply'), v0(addr, probeIface, 'token'), v0(addr, probeIface, 'saleToken')]);
    const kind = quote !== undefined ? 'sale' : (symbol !== undefined && decimals !== undefined && supply !== undefined) ? 'token' : 'other';
    const tokenAddr = [tok, tok2].find(x => x && x !== ZERO);
    return { addr, kind, quote, symbol, decimals: decimals !== undefined ? Number(decimals) : undefined, tokenAddr };
  }
  async function liquidity(token, dec = 18) {
    const pair = await v0(FACTORY, factoryIface, 'getPair', [token, WBNB]);
    if (!pair || pair === ZERO) return null;
    const [res, t0] = await Promise.all([viewCall(pair, pairIface, 'getReserves'), v0(pair, pairIface, 'token0')]);
    if (!res || !t0) return null;
    const bnbIsT0 = t0.toLowerCase() === WBNB.toLowerCase();
    const bnb = Number(ethers.formatEther(bnbIsT0 ? res[0] : res[1])), tk = Number(ethers.formatUnits(bnbIsT0 ? res[1] : res[0], dec));
    const out = await v0(ROUTER, routerIface, 'getAmountsOut', [10n ** BigInt(dec), [token, WBNB]]);
    return { pair, bnb, tokens: tk, priceBnb: out ? Number(ethers.formatEther(out[out.length - 1])) : 0 };
  }
  const revertText = e => trim(e?.info?.error?.message || e?.error?.message || e?.shortMessage || e?.message, 140);
  async function dryRun(from, to, value, data) {   // ব্যয় ছাড়া সিমুলেশন (eth_estimateGas)
    const tx = { from, to, value: ethers.toQuantity(value), data };
    try { const g = await provider.send('eth_estimateGas', [tx, 'latest', { [from]: { balance: ethers.toQuantity(ethers.parseEther('100')) } }]); return { ok: true, gas: Number(BigInt(g)) }; }
    catch { try { const g = await provider.send('eth_estimateGas', [tx, 'latest']); return { ok: true, gas: Number(BigInt(g)) }; } catch (e) { return { ok: false, err: humanError(e).split('\n')[0] + ' — ' + revertText(e) }; } }
  }
  async function fetchAbi(addr) {                  // ঐচ্ছিক: ETHERSCAN_KEY থাকলে ABI থেকে payable ফাংশন বের করে
    const key = process.env.ETHERSCAN_KEY || process.env.BSCSCAN_KEY; if (!key) return null;
    try {
      const r = await fetch(`https://api.etherscan.io/v2/api?chainid=56&module=contract&action=getabi&address=${addr}&apikey=${key}`, { signal: AbortSignal.timeout(8000) });
      const j = await r.json(); return j.status === '1' ? JSON.parse(j.result) : null;
    } catch { return null; }
  }

  // ============ বিশ্লেষণ ============
  async function analyze(input) {
    const text = String(input || '').trim();
    const hint = re => re.exec(text)?.[1];
    const urls = [...new Set(text.match(/https?:\/\/[^\s<>"')\]]+/g) || [])].slice(0, 3);
    const referrer = hint(/\b(?:referrer|referral|ref)\b\s*(?:address)?\s*[:=\-]?\s*(0x[a-fA-F0-9]{40})/i) || getAdminWallet();
    const saleHint = hint(/\b(?:sale|mint|contract)\b\s*(?:address)?\s*[:=\-]?\s*(0x[a-fA-F0-9]{40})/i);
    const tokenHint = hint(/\btoken\b\s*(?:address)?\s*[:=\-]?\s*(0x[a-fA-F0-9]{40})/i);
    const fnHint = hint(/\bfn\s*[:=]\s*([A-Za-z_]\w*\s*\([^)]*\))/i);
    const bonus = Number(hint(/\bbonus\s*[:=]?\s*\$?(\d+(?:\.\d+)?)/i) ?? BONUS_USD);
    const valueHint = hint(/(\d+(?:\.\d+)?)\s*bnb/i);
    const titleHint = hint(/\btitle\s*[:=]\s*([^\n]+)/i);
    const bnDigits = text.replace(/[০-৯]/g, d => '০১২৩৪৫৬৭৮৯'.indexOf(d));   // বাংলা সংখ্যাও বোঝে
    const sharesRaw = /\b(?:shares?|mints?|qty|quantity|count)\s*[:=\-]?\s*(\d{1,3})\b(?!\.\d)(?!\s*bnb)/i.exec(bnDigits)?.[1]
      || /(\d{1,3})\s*(?:টা|টি|ta|x|times?|shares?|mints?)?\s*(?:মিন্ট|mint)/i.exec(bnDigits)?.[1]
      || /(?:মিন্ট|mint)\s*(?:করবে|করো|কর)?\s*[:=\-]?\s*(\d{1,3})\b(?!\.\d)(?!\s*bnb)/i.exec(bnDigits)?.[1];
    const sharesHint = Math.min(100, Math.max(0, Math.floor(Number(sharesRaw) || 0)));
    const poolHint = hint(/\bpool\s*[:=]\s*([\w.]+)/i);
    const flags = []; const add = (lvl, t) => flags.push({ lvl, t });
    if (!ethers.isAddress(referrer)) add('bad', 'Referrer অ্যাড্রেস ঠিক নয়');

    // ১) লিঙ্ক থেকে অ্যাড্রেস + API কনফিগ
    const pages = await Promise.all(urls.map(harvestUrl));
    const api = pages.find(p => p.api)?.api || null, cfg = pages.find(p => p.cfg)?.cfg || null, preflight = pages.find(p => p.preflight)?.preflight || null;
    const cfgAddr = [];
    if (cfg) for (const [k, v] of Object.entries(cfg)) if (typeof v === 'string' && ethers.isAddress(v) && /sale|contract|token|mint/i.test(k)) cfgAddr.push(v);
    const skip = new Set([WBNB, USDT, ROUTER, FACTORY, ZERO, referrer].map(x => String(x).toLowerCase()));
    const seen = new Set(); const cands = [];
    for (const a of [saleHint, tokenHint, ...cfgAddr, ...(text.match(ADDR_RE) || []), ...pages.flatMap(p => p.addrs)]) {
      if (!a || !ethers.isAddress(a)) continue; const k = a.toLowerCase();
      if (seen.has(k) || skip.has(k)) continue; seen.add(k); cands.push(ethers.getAddress(a));
      if (cands.length >= 10) break;
    }
    if (!cands.length) add('bad', 'কোনো কন্ট্রাক্ট অ্যাড্রেস পাওয়া যায়নি — লিঙ্ক/অ্যাড্রেস/প্রম্পট ঠিকমতো দিন');
    const infos = (await Promise.all(cands.map(probe))).filter(Boolean);
    let sale = infos.find(x => x.kind === 'sale');
    if (!sale && preflight && cfg) { const sa = Object.entries(cfg).find(([k, v]) => typeof v === 'string' && ethers.isAddress(v) && /sale/i.test(k))?.[1];
      const ta = Object.entries(cfg).find(([k, v]) => typeof v === 'string' && ethers.isAddress(v) && /token/i.test(k))?.[1];
      if (sa) sale = { addr: ethers.getAddress(sa), kind: 'sale', quote: ethers.parseEther(String((Number(cfg.mint_cost10_bnb) || 0.02) / 10)), tokenAddr: ta }; }
    let tokenInfo = tokenHint && infos.find(x => x.addr.toLowerCase() === tokenHint.toLowerCase())
      || (sale?.tokenAddr && (infos.find(x => x.addr.toLowerCase() === sale.tokenAddr.toLowerCase()) || await probe(sale.tokenAddr)))
      || infos.find(x => x.kind === 'token' && x.addr !== sale?.addr);
    const price = await bnbUsd();
    const ownerAddr = await ownerWallet().catch(() => null);
    const from = ownerAddr || ethers.Wallet.createRandom().address, ownerWalletUsed = !!ownerAddr;
    const draft = { input: trim(text, 300), referrer, bonus, api, preflight, cfg: undefined, flags, cands, infos: infos.map(i => ({ addr: i.addr, kind: i.kind, symbol: i.symbol })), price, at: Date.now() };
    const sym = tokenInfo?.symbol || sale?.symbol || '';
    draft.title = titleHint ? trim(titleHint, 40) : (sym ? `${sym} Offer` : (pages[0]?.title || 'New Offer'));

    // ২) পুল ফিল্ড (API কনফিগ থেকে সংখ্যার ফিল্ড)
    draft.poolFields = cfg ? Object.entries(cfg).filter(([k, v]) => /pool|reward|remain|left|avail/i.test(k) && Number.isFinite(Number(v)) && typeof v !== 'boolean').slice(0, 6).map(([k, v]) => [k, Number(v)]) : [];
    draft.poolKey = poolHint || draft.poolFields[0]?.[0] || null;

    if (sale) {                                            // ===== YiBin-ধরনের সেল: মিন্ট + অটো সেল =====
      draft.kind = 'yibin'; draft.sale = sale.addr; draft.token = tokenInfo?.addr || null;
      draft.shares = sharesHint || YIBIN_DEFAULT.shares;
      if (!sharesHint) add('warn', `কয়টা মিন্ট হবে বলা হয়নি, তাই ডিফল্ট ${draft.shares}টা ধরা হয়েছে — বদলাতে "shares: <সংখ্যা>" লিখুন`);
      else add('ok', `প্রতি ওয়ালেটে ঠিক ${draft.shares}টা মিন্ট হবে`);
      if (!draft.token) add('bad', 'সেল কন্ট্রাক্টে টোকেন অ্যাড্রেস পাওয়া যায়নি — "token: 0x..." দিয়ে আবার দিন');
      const quote = sale.quote;
      draft.quoteBnb = Number(ethers.formatEther(quote));
      const needWei = quote * BigInt(draft.shares) * 101n / 100n + (price ? ethers.parseEther((BUFFER_USD / price).toFixed(18)) : 0n);
      draft.needBnb = Number(ethers.formatEther(needWei));
      if (cfg) {
        const est = Number(cfg.est_sell10_bnb), cost = Number(cfg.mint_cost10_bnb);
        if (Number.isFinite(est) && Number.isFinite(cost) && est > 0) { draft.estSellBnb = est; draft.profitBnb = est - cost; }
        const closed = ['orders_closed', 'pool_stopped', 'sale_paused'].filter(k => cfg[k]);
        if (closed.length) add('bad', 'অফার এখন বন্ধ: ' + closed.join(', '));
      }
      const [mg, ab, en] = await Promise.all(['migrated', 'aborted', 'saleEnded'].map(fn => v0(sale.addr, saleIface, fn)));
      if (mg === false) add('bad', 'সেল এখনো চালু হয়নি (migrated=false)');
      if (ab === true) add('bad', 'সেল aborted'); if (en === true) add('bad', 'সেল শেষ (saleEnded)');
      if (draft.token) {
        const dec = tokenInfo?.decimals ?? 18; draft.symbol = tokenInfo?.symbol || '?';
        draft.liq = await liquidity(draft.token, dec);
        if (!draft.liq) add('warn', 'PancakeSwap-এ টোকেন/BNB পেয়ার নেই — এখনই বিক্রি করা নাও যেতে পারে');
        else if (draft.liq.bnb < 2) add('warn', `লিকুইডিটি কম (${fnum(draft.liq.bnb, 3)} BNB) — সেলে বড় প্রাইস ইমপ্যাক্ট হবে`);
        else add('ok', `সেল পথ আছে: লিকুইডিটি ${fnum(draft.liq.bnb, 2)} BNB`);
      }
      if (preflight) { const pf = await (await fetch(`${preflight}?address=${from}&shares=${draft.shares}&referrer=${referrer}`)).json().catch(() => ({}));
        if (pf.transaction) { draft.dry = await dryRun(from, pf.transaction.to, BigInt(pf.transaction.value), pf.transaction.data); add('ok', 'Preflight mint route পাওয়া গেছে — bot নিজে fresh হিসাব নিয়ে mint করবে'); }
        else draft.dry = { ok: false, err: 'preflight: ' + (pf.error?.code || pf.error || 'unknown') }; }
      else { const data = saleIface.encodeFunctionData('mintPhase2', [referrer]);
        draft.dry = await dryRun(from, sale.addr, quote * 102n / 100n, data); }
      draft.dry.from = ownerWalletUsed ? 'আপনার ওয়ালেট' : 'নতুন টেস্ট অ্যাড্রেস';
      if (draft.dry.ok) add('ok', `মিন্ট সিমুলেশন সফল (${draft.dry.from}, gas ${fnum(draft.dry.gas, 0)})`);
      else add(ownerWalletUsed ? 'bad' : 'warn', `মিন্ট সিমুলেশন ব্যর্থ (${draft.dry.from}): ${draft.dry.err}`);
      if (!api) add('warn', 'API পাওয়া যায়নি: preregister/লাইভ প্রফিট ছাড়াই চলবে। অফারটির নিজস্ব preregister লাগলে মিন্ট ব্যর্থ হবে — আগে নিজের ওয়ালেটে টেস্ট করুন');
      if (draft.needBnb > Number(process.env.MAX_BNB || 0.1)) add('warn', `মোট খরচ ${fnum(draft.needBnb)} BNB, MAX_BNB (${process.env.MAX_BNB || 0.1}) এর বেশি — বাড়াতে না দিলে মিন্ট থামবে`);
    } else {                                               // ===== জেনেরিক: একটি payable ফাংশন কল (শুধু কেনা) =====
      draft.kind = 'generic';
      const to = saleHint || infos.find(x => x.kind === 'other')?.addr || infos.find(x => x.kind === 'token')?.addr;
      draft.sale = to || null; draft.token = tokenInfo?.addr || null;
      let fnSig = fnHint ? fnHint.trim() : null;
      if (!fnSig && to) {
        const abi = await fetchAbi(to);
        const cand = (abi || []).filter(f => f.type === 'function' && f.stateMutability === 'payable' && /mint|buy|purchase|join|participate|claim|subscribe/i.test(f.name));
        if (cand.length === 1) fnSig = `${cand[0].name}(${cand[0].inputs.map(i => i.type).join(',')})`;
        else if (cand.length > 1) add('warn', 'একাধিক payable ফাংশন: ' + cand.map(f => f.name).join(', ') + ' — "fn: mint(address)" লিখে দিন');
        else if (!abi) add('warn', 'ABI পাওয়া যায়নি (ETHERSCAN_KEY নেই বা কন্ট্রাক্ট ভেরিফাইড নয়) — "fn: mint(address)" লিখে দিন');
      }
      if (!to) add('bad', 'যে কন্ট্রাক্টে কল হবে সেটা পাওয়া যায়নি');
      else if (!fnSig) add('bad', 'কোন ফাংশন কল হবে বোঝা যায়নি');
      else {
        try {
          const iface = new ethers.Interface([`function ${fnSig} payable`]); const f = iface.fragments[0];
          const args = f.inputs.map(i => i.type === 'address' ? (/ref|invite|parent|upline|sponsor/i.test(i.name) ? referrer : '{wallet}') : null);
          if (args.includes(null)) throw new Error('ফাংশনে address ছাড়া অন্য প্যারামিটার আছে — config.json-এ হাতে লিখতে হবে');
          let value = valueHint ? ethers.parseEther(valueHint) : 0n;
          if (!valueHint) for (const n of ['mintPrice', 'price', 'cost', 'mintFee', 'getPrice', 'fee']) { const x = await v0(to, new ethers.Interface([`function ${n}() view returns (uint256)`]), n); if (x) { value = x; break; } }
          draft.generic = { name: f.name, sig: f.format('minimal').replace(/^function /, '').replace(/ payable$/, ''), args, bnb: ethers.formatEther(value) };
          draft.needBnb = Number(ethers.formatEther(value));
          const data = iface.encodeFunctionData(f.name, args.map(a => a === '{wallet}' ? from : a));
          draft.dry = await dryRun(from, to, value, data); draft.dry.from = ownerWalletUsed ? 'আপনার ওয়ালেট' : 'নতুন টেস্ট অ্যাড্রেস';
          if (draft.dry.ok) add('ok', `${f.name} সিমুলেশন সফল (gas ${fnum(draft.dry.gas, 0)})`); else add('bad', `${f.name} সিমুলেশন ব্যর্থ: ${draft.dry.err}`);
          add('warn', 'জেনেরিক অফারে শুধু কেনা/কল হয়, অটো-সেল নেই (সেল আলাদা কোড লাগে)');
        } catch (e) { add('bad', trim(e.message, 140)); }
      }
    }
    if (bonus > 0) add('ok', `ইউজার বোনাস: $${bonus.toFixed(2)}`);
    return draft;
  }

  // ============ প্রিভিউ ============
  const icon = l => l === 'ok' ? '✅' : l === 'warn' ? '⚠️' : '❌';
  function previewText(x) {
    const kindName = x.kind === 'yibin' ? 'মিন্ট + অটো সেল' : 'জেনেরিক (শুধু কল)';
    const L = ['🧪 নতুন অফার — প্রিভিউ (এখনো কেউ দেখছে না)', '━━━━━━━━━━━━━━', `📛 ${x.title}`, `🧩 ধরন: ${kindName}`];
    if (x.sale) L.push(`📄 Contract: ${x.sale}`);
    if (x.token) L.push(`🪙 Token: ${x.symbol || ''} ${x.token}`);
    L.push(`👥 Referrer: ${x.referrer}`, `🔗 API: ${x.api ? 'পাওয়া গেছে' : 'নেই'}`);
    if (x.kind === 'yibin') {
      L.push('', '— মিন্ট —', `💵 প্রতি শেয়ার: ${fnum(x.quoteBnb)} BNB`, `📦 শেয়ার/ওয়ালেট: ${x.shares}`,
        `💰 মোট লাগবে (১% + গ্যাস বাফার সহ): ${fnum(x.needBnb)} BNB${x.price ? ` ≈ $${fnum(x.needBnb * x.price, 2)}` : ''}`);
      if (x.estSellBnb != null) L.push(`↩️ বিক্রিতে ফেরত (API অনুমান): ${fnum(x.estSellBnb)} BNB`, `${x.profitBnb >= 0 ? '📈 আনুমানিক লাভ' : '📉 আনুমানিক লস'}: ${fnum(Math.abs(x.profitBnb))} BNB${x.price ? ` ≈ $${fnum(Math.abs(x.profitBnb) * x.price, 2)}` : ''}`);
      else L.push('↩️ ফেরত/লাভ: আগে থেকে জানা যায় না (API নেই) — নিজের ওয়ালেটে টেস্ট করলে আসল সংখ্যা দেখা যাবে');
      if (x.liq) L.push('', '— সেল —', `🏊 লিকুইডিটি: ${fnum(x.liq.bnb, 3)} BNB`, `💱 ১ ${x.symbol} = ${fnum(x.liq.priceBnb, 8)} BNB`);
    } else if (x.generic) L.push('', '— কল —', `🛠 ${x.generic.sig}`, `💵 Value: ${x.generic.bnb} BNB`, `👤 Args: ${x.generic.args.map(a => a === '{wallet}' ? 'ইউজারের ওয়ালেট' : a.slice(0, 8) + '…').join(', ') || '—'}`);
    if (x.poolFields?.length) L.push('', '— রিওয়ার্ড পুল (API ফিল্ড) —', ...x.poolFields.map(([k, v]) => `${k === x.poolKey ? '👉' : '•'} ${k}: ${fnum(v, 4)}`), x.poolKey ? `লাইভ দেখাবে: ${x.poolKey}` : '');
    L.push('', '— যাচাই —', ...x.flags.map(f => `${icon(f.lvl)} ${f.t}`));
    return L.filter(s => s !== undefined).join('\n').slice(0, 3900);
  }
  const drafts = new Map();   // id -> draft
  const previewKb = (id, x) => {
    const bad = x.flags.some(f => f.lvl === 'bad');
    return Markup.inlineKeyboard([
      ...(bad ? [] : [[Markup.button.callback('🧑‍💻 আগে শুধু আমি টেস্ট করব', `oa:test:${id}`)], [Markup.button.callback('🚀 সবার জন্য লাইভ + নোটিফিকেশন', `oa:pub:${id}`)], [Markup.button.callback('🔕 সবার জন্য লাইভ (নোটিফিকেশন ছাড়া)', `oa:quiet:${id}`)]]),
      [Markup.button.callback('🔁 আবার চেক', `oa:re:${id}`), Markup.button.callback('🗑 বাতিল', `oa:del:${id}`)]]);
  };

  // ============ লাইভ করা ============
  function slug(x) { const b = (x.symbol || x.title || 'offer').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 10) || 'offer'; const ids = new Set(allOffers().map(o => o.id)); let id = b, n = 2; while (ids.has(id) || id === 'yibin') id = b + n++; return id; }
  function publish(x, ownerOnly) {
    const list = allOffers(), id = slug(x);
    const entry = { id, title: x.title, active: true, ownerOnly: !!ownerOnly, bonus: x.bonus, referrer: x.referrer, createdAt: Date.now() };
    if (x.kind === 'yibin') Object.assign(entry, { job: 'yibin', sale: x.sale, token: x.token, ...(x.api ? { api: x.api } : {}), ...(x.preflight ? { preflight: x.preflight } : {}), shares: x.shares, costBnb: String(+x.needBnb.toFixed(6)), ...(x.poolKey ? { poolKey: x.poolKey } : {}) });
    else {
      const jobKey = 'g_' + id, cfg = readJson(CONFIG_FILE, {});
      cfg[jobKey] = { title: x.title, steps: [{ name: x.generic.name, to: x.sale, bnb: x.generic.bnb, fn: x.generic.sig, args: x.generic.args }] };
      writeJson(CONFIG_FILE, cfg); Object.assign(entry, { job: jobKey, costBnb: x.generic.bnb });
    }
    list.push(entry); writeJson(OFFERS_FILE, list); return entry;
  }
  async function notifyWatchers(o) {            // "খুললে জানাও" চেপে রাখা ইউজারদের খবর দেয়, তারপর তালিকা মুছে
    let rows = []; try { rows = db.prepare('SELECT uid FROM offer_watch WHERE offer_id=?').all(o.id); } catch {}
    for (const r of rows) {
      await bot.telegram.sendMessage(r.uid, `🔔 Good news! "${o.title}" is open again.`, Markup.inlineKeyboard([[Markup.button.callback('🚀 Open offer', `offer:${o.id}`)]])).catch(() => {});
      await sleep(55);
    }
    try { db.prepare('DELETE FROM offer_watch WHERE offer_id=?').run(o.id); } catch {}
  }
  // ---- অফার চালু/বন্ধ হলে সবাইকে নোটিফিকেশন (মালিক নিজে বদলালে) ----
  let statusChain = Promise.resolve();          // পরপর ঘনঘন অন/অফ করলেও মেসেজ ক্রমানুসারে যায়, মিশে যায় না
  function announceStatus(o, isLive) {
    if (!o || o.ownerOnly) return;              // শুধু-মালিক টেস্ট অফারে কাউকে জানানো হয় না
    statusChain = statusChain.then(async () => {
      const text = isLive
        ? `🟢 Offer is LIVE again!\n━━━━━━━━━━━━━━\n🚀 ${o.title}\nThis offer is open right now. Tap below to continue.`
        : `🔴 Offer is OFF now\n━━━━━━━━━━━━━━\n🚀 ${o.title}\nThis offer has ended or is paused for the moment. We will tell you the moment it is live again.`;
      const kb = Markup.inlineKeyboard(isLive ? [[Markup.button.callback('🚀 Open offer', `offer:${o.id}`)]] : [[Markup.button.callback('🚀 Offers', 'offers:all')]]);
      const muted = new Set(); try { for (const r of db.prepare('SELECT uid FROM notif_off').all()) muted.add(r.uid); } catch {}
      let ok = 0, fail = 0;
      for (const u of userIds()) {
        if (muted.has(u) && u !== String(OWNER_ID)) continue;
        for (let tryN = 0; tryN < 2; tryN++) {
          try { await bot.telegram.sendMessage(u, text, kb); ok++; break; }
          catch (e) { const ra = e?.response?.parameters?.retry_after; if (ra && tryN === 0) { await sleep((ra + 1) * 1000); continue; } fail++; break; }
        }
        await sleep(55);
      }
      bot.telegram.sendMessage(OWNER_ID, `📣 ${isLive ? '🟢 চালু' : '🔴 বন্ধ'} নোটিফিকেশন: ${ok} জনের কাছে গেছে, ${fail} জনের কাছে যায়নি।`).catch(() => {});
    }).catch(() => {});
  }
  function userIds() { const ids = new Set([String(OWNER_ID)]); try { for (const u of fs.readdirSync(path.join(DATA, 'users'))) if (/^\d+$/.test(u)) ids.add(u); } catch {} return [...ids]; }
  async function broadcast(entry, x) {
    const text = `🆕 New offer is live!\n━━━━━━━━━━━━━━\n🚀 ${entry.title}\n` + (x?.needBnb ? `💵 Cost: about ${fnum(x.needBnb)} BNB${x.price ? ` (≈ $${fnum(x.needBnb * x.price, 2)})` : ''}, fees included\n` : '') + (entry.bonus > 0 ? `🎁 Bonus: $${Number(entry.bonus).toFixed(2)}\n` : '') + '\nTap below to see the live price, reward pool and your wallets.';
    const kb = Markup.inlineKeyboard([[Markup.button.callback('🚀 Open offer', `offer:${entry.id}`)], [Markup.button.callback('🔕 Turn off new-offer alerts', 'notif:off')]]);
    let ok = 0, fail = 0;
    const muted = new Set(); try { for (const r of db.prepare('SELECT uid FROM notif_off').all()) muted.add(r.uid); } catch {}
    for (const u of userIds()) {
      if (muted.has(u) && u !== String(OWNER_ID)) continue;   // অ্যালার্ট বন্ধ করা ইউজারকে পাঠানো হয় না
      for (let tryN = 0; tryN < 2; tryN++) {
        try { await bot.telegram.sendMessage(u, text, kb); ok++; break; }
        catch (e) { const ra = e?.response?.parameters?.retry_after; if (ra && tryN === 0) { await sleep((ra + 1) * 1000); continue; } fail++; break; }
      }
      await sleep(55);
    }
    return { ok, fail };
  }

  // ============ কমান্ড ============
  const USAGE = '➕ নতুন অফার\n\nএখন অফারের লিঙ্ক / কন্ট্রাক্ট অ্যাড্রেস / প্রম্পট (রেফার কোড সহ) এই চ্যাটে পাঠিয়ে দিন।\n\nঐচ্ছিক লাইন: referrer: 0x…, token: 0x…, fn: mint(address), 0.01 BNB, bonus: 0.2, shares: 10, pool: <ফিল্ড>\n\n(বাতিল করতে /cancel)';
  const awaiting = new Map();   // ownerId -> মেয়াদ (১০ মিনিট)
  async function runAnalyze(ctx, input) {
    const wait = await ctx.reply('🔎 বিশ্লেষণ চলছে…');
    try {
      const x = await analyze(input); const id = Math.random().toString(36).slice(2, 10);
      drafts.set(id, x); setTimeout(() => drafts.delete(id), 30 * 60_000).unref?.();
      await ctx.telegram.deleteMessage(ctx.chat.id, wait.message_id).catch(() => {});
      await ctx.reply(previewText(x), previewKb(id, x));
    } catch (e) { await ctx.reply('❌ বিশ্লেষণ ব্যর্থ: ' + humanError(e)); }
  }
  bot.command('addoffer', async ctx => {
    if (!isOwner(ctx)) return;
    const input = ctx.message.text.replace(/^\/addoffer(@\w+)?\s*/i, '') || ctx.message.reply_to_message?.text || ctx.message.reply_to_message?.caption || '';
    if (!input.trim()) { awaiting.set(String(ctx.from.id), Date.now() + 10 * 60_000); return ctx.reply(USAGE); }
    return runAnalyze(ctx, input);
  });
  bot.command('cancel', async (ctx, next) => { if (isOwner(ctx) && awaiting.delete(String(ctx.from.id))) return ctx.reply('❌ বাতিল।'); return next(); });
  bot.action('oa:new', async ctx => {            // Offers স্ক্রিনের "➕ Add Offer" বাটন (শুধু মালিক)
    await ctx.answerCbQuery().catch(() => {}); if (!isOwner(ctx)) return;
    awaiting.set(String(ctx.from.id), Date.now() + 10 * 60_000); await ctx.reply(USAGE);
  });
  bot.on('text', async (ctx, next) => {          // বাটন চাপার পর পাঠানো লেখা = অফারের ইনপুট
    if (!isOwner(ctx)) return next();
    const k = String(ctx.from.id), exp = awaiting.get(k); if (!exp) return next();
    const tx = ctx.message.text || '';
    if (Date.now() > exp || isMenuText(tx.trim())) { awaiting.delete(k); return next(); }
    awaiting.delete(k); return runAnalyze(ctx, tx);
  });
  // ---- অফার ম্যানেজ (বাটন) ----
  const stateIcon = o => o.autoPaused ? '⏸' : o.active === false ? '⛔' : o.ownerOnly ? '🧑‍💻' : '🟢';
  function manageView() {
    const l = allOffers(), rows = [];
    for (const o of l) { rows.push([Markup.button.callback(`${stateIcon(o)} ${o.title}`.slice(0, 28), `oa:tg:${o.id}`), Markup.button.callback(`🎁 ${bonusLabel(o)}`, `oa:bn:${o.id}`)]); if (o.ownerOnly && o.active !== false) rows.push([Markup.button.callback(`🚀 Go live: ${o.title}`.slice(0, 40), `oa:gl:${o.id}`)]); }
    if (!l.some(o => o.id === 'yibin')) rows.push([Markup.button.callback(`🎁 Yibin (বিল্ট-ইন): ${bonusLabel(readAdmin().yibin || {})}`, 'oa:bn:yibin')]);
    rows.push([Markup.button.callback('💼 মেইন ওয়ালেট', 'oa:wl'), Markup.button.callback('➕ Add Offer', 'oa:new')]);
    return { text: l.length ? `💼 মেইন ওয়ালেট: ${shortA(getAdminWallet())}\n🎁 = ইউজার বোনাস (চাপলে বদলান)\n\n` + '⚙️ অফার ম্যানেজ\n🟢 সবার জন্য লাইভ · 🧑‍💻 শুধু আপনি · ⛔ বন্ধ\n\nঅফারের নামে চাপলে লাইভ/বন্ধ বদলাবে।' : '⚙️ এখনো কোনো অফার নেই।', kb: Markup.inlineKeyboard(rows) };
  }
  async function showManage(ctx) { const v = manageView(); try { await ctx.editMessageText(v.text, v.kb); } catch (e) { if (!/not modified/i.test(e.message)) await ctx.reply(v.text, v.kb); } }
  bot.action('oa:manage', async ctx => { await ctx.answerCbQuery().catch(() => {}); if (isOwner(ctx)) await showManage(ctx); });
  bot.action(/^oa:tg:([\w-]+)$/, async ctx => {
    await ctx.answerCbQuery().catch(() => {}); if (!isOwner(ctx)) return;
    const list = allOffers(), o = list.find(z => z.id === ctx.match[1]); if (!o) return;
    const wasOff = o.active === false; o.active = wasOff; delete o.autoPaused; delete o.pauseWhy; writeJson(OFFERS_FILE, list);
    if (wasOff) notifyWatchers(o); announceStatus(o, wasOff); await showManage(ctx);
  });
  async function goLive(ctx, id) {
    const list = allOffers(), o = list.find(z => z.id === id); if (!o) return ctx.reply('অফার পাওয়া যায়নি।');
    delete o.ownerOnly; o.active = true; writeJson(OFFERS_FILE, list);
    await ctx.reply(`✅ "${o.title}" এখন সবার জন্য লাইভ। নোটিফিকেশন পাঠানো হচ্ছে…`);
    const r = await broadcast(o, { needBnb: Number(o.costBnb) || 0 }); await ctx.reply(`📣 ${r.ok} জনের কাছে গেছে, ${r.fail} জনের কাছে যায়নি।`);
  }
  bot.action(/^oa:gl:([\w-]+)$/, async ctx => { await ctx.answerCbQuery().catch(() => {}); if (isOwner(ctx)) await goLive(ctx, ctx.match[1]); });
  bot.action(/^oa:(test|pub|quiet|re|del):(\w+)$/, async ctx => {
    if (!isOwner(ctx)) return ctx.answerCbQuery().catch(() => {});
    const [, act, id] = ctx.match; const x = drafts.get(id);
    await ctx.answerCbQuery().catch(() => {});
    if (!x) return ctx.reply('⌛ এই প্রিভিউয়ের সময় শেষ। আবার /addoffer দিন।');
    if (act === 'del') { drafts.delete(id); return ctx.editMessageText('🗑 বাতিল করা হয়েছে।').catch(() => {}); }
    if (act === 're') {
      try { const y = await analyze(x.input); y.title = x.title; drafts.set(id, y); await ctx.editMessageText(previewText(y), previewKb(id, y)); }
      catch (e) { if (!/not modified/i.test(e.message)) await ctx.reply('❌ ' + humanError(e)); } return;
    }
    if (x.flags.some(f => f.lvl === 'bad')) return ctx.reply('❌ গুরুতর সমস্যা আছে, লাইভ করা যাবে না।');
    drafts.delete(id);
    try {
      const entry = publish(x, act === 'test');
      if (act === 'test') return ctx.editMessageText(`🧑‍💻 টেস্ট মোড: "${entry.title}" এখন শুধু আপনি দেখছেন।\n🚀 Offers মেনুতে গিয়ে নিজের ওয়ালেটে আসল মিন্ট+সেল করে দেখুন।\nঠিক থাকলে: /golive ${entry.id}`);
      await ctx.editMessageText(`✅ "${entry.title}" লাইভ হয়েছে (id: ${entry.id})` + (act === 'pub' ? '\n📣 সবাইকে নোটিফিকেশন পাঠানো হচ্ছে…' : ''));
      if (act === 'pub') { const r = await broadcast(entry, x); await ctx.reply(`📣 নোটিফিকেশন শেষ: ${r.ok} জনের কাছে গেছে, ${r.fail} জনের কাছে যায়নি (ব্লক/বন্ধ)।`); }
    } catch (e) { await ctx.reply('❌ লাইভ করা যায়নি: ' + humanError(e)); }
  });
  bot.command('golive', async ctx => { if (!isOwner(ctx)) return; await goLive(ctx, ctx.message.text.split(/\s+/)[1]); });
  const toggle = (name, fn) => bot.command(name, async ctx => {
    if (!isOwner(ctx)) return; const id = ctx.message.text.split(/\s+/)[1];
    const list = allOffers(), o = list.find(z => z.id === id); if (!o) return ctx.reply('অফার পাওয়া যায়নি। /offers_admin দেখুন।');
    const wasOff = o.active === false; fn(o); writeJson(OFFERS_FILE, list);
    const nowOff = o.active === false; if (wasOff && !nowOff) notifyWatchers(o);
    if (wasOff !== nowOff) announceStatus(o, !nowOff);   // আসলেই অবস্থা বদলালে তবেই নোটিফিকেশন
    await ctx.reply(`✅ ${o.title}: ${o.active === false ? 'বন্ধ' : o.ownerOnly ? 'শুধু আপনি দেখছেন' : 'লাইভ'}`);
  });
  toggle('closeoffer', o => { o.active = false; delete o.autoPaused; }); toggle('openoffer', o => { o.active = true; delete o.autoPaused; delete o.pauseWhy; });
  bot.command('setpool', async ctx => {
    if (!isOwner(ctx)) return; const [, id, k] = ctx.message.text.split(/\s+/);
    const list = allOffers(), o = list.find(z => z.id === id); if (!o || !k) return ctx.reply('ব্যবহার: /setpool <offer-id> <api-ফিল্ডের নাম>');
    o.poolKey = k; writeJson(OFFERS_FILE, list); await ctx.reply(`✅ ${o.title}: লাইভ পুল = ${k}`);
  });
  bot.command('setshares', async ctx => {      // ব্যবহার: /setshares <offer-id> <সংখ্যা>
    if (!isOwner(ctx)) return; const [, id, k] = ctx.message.text.split(/\s+/); const num = Math.floor(Number(k));
    const list = allOffers(), o = list.find(z => z.id === id);
    if (!o || !Number.isFinite(num) || num < 1 || num > 100) return ctx.reply('ব্যবহার: /setshares <offer-id> <১-১০০>');
    if (o.job !== 'yibin') return ctx.reply('এই অফারে মিন্ট সংখ্যা ঠিক করা যায় না (শুধু মিন্ট+সেল অফারে)।');
    o.shares = num; writeJson(OFFERS_FILE, list); await ctx.reply(`✅ ${o.title}: প্রতি ওয়ালেটে ঠিক ${num}টা মিন্ট হবে।`);
  });
  bot.command('offers_admin', async ctx => {
    if (!isOwner(ctx)) return; const l = allOffers();
    await ctx.reply(l.length ? l.map(o => `${o.active === false ? '⛔' : o.ownerOnly ? '🧑‍💻' : '🟢'} ${o.id} — ${o.title}`).join('\n') + '\n\n/closeoffer <id> · /openoffer <id> · /golive <id> · /setpool <id> <ফিল্ড> · /setshares <id> <সংখ্যা>' : 'কোনো অফার নেই।');
  });

  // ============ লাইভ পুল (অফার স্ক্রিনের জন্য) ============
  const poolCache = new Map();
  async function readPool(o) {
    const c = poolCache.get(o.id); if (c && Date.now() - c.at < 2500) return c.p;
    const p = (async () => {
      if (o.api && o.poolKey) { const n = Number((await cfgFetch(o.api))?.[o.poolKey]); if (Number.isFinite(n)) return { value: n, label: o.poolLabel || 'Reward pool', unit: '' }; }
      return null;
    })().catch(() => null);
    poolCache.set(o.id, { at: Date.now(), p }); return p;
  }
  // ============ অফার ওয়াচডগ: অফার নিজে নিজে মেনটেইন হয় ============
  // প্রতি মিনিটে প্রতিটি লাইভ অফারের আসল অবস্থা দেখে: সেল শুরু/শেষ/aborted, API-র বন্ধ ফ্ল্যাগ, রিওয়ার্ড পুল শূন্য।
  // দুইবার পরপর বন্ধ দেখলে অফার ইউজারদের মেনু থেকে সরে যায় (ব্যর্থ মিন্ট আর খরচ বাঁচে) আর আপনি নোটিফিকেশন পান।
  // আবার ঠিক হলে (আর আপনি নিজে বন্ধ না করে থাকলে) নিজে থেকে ফিরে আসে। আপনার হাতে বন্ধ/খোলা অফারে এটা হাত দেয় না।
  async function offerHealth(o) {
    if (o.job !== 'yibin' || !ethers.isAddress(o.sale || '')) return { open: true, why: '', known: false };
    const [mg, ab, en] = await Promise.all(['migrated', 'aborted', 'saleEnded'].map(fn => v0(o.sale, saleIface, fn)));
    const why = [];
    if (mg === false) why.push('সেল চালু হয়নি');
    if (ab === true) why.push('সেল aborted');
    if (en === true) why.push('সেল শেষ');
    let known = mg !== undefined || ab !== undefined || en !== undefined;
    if (o.api) {
      try {
        const cfg = await cfgFetch(o.api); known = true;
        for (const k of ['orders_closed', 'pool_stopped', 'sale_paused']) if (cfg[k]) why.push(k);
        if (o.poolKey && Number.isFinite(Number(cfg[o.poolKey])) && Number(cfg[o.poolKey]) <= 0) why.push('রিওয়ার্ড পুল শূন্য');
      } catch {}
    }
    return { open: !why.length, why: why.join(', '), known };
  }
  const strikes = new Map();
  const tell = text => bot.telegram.sendMessage(OWNER_ID, text, Markup.inlineKeyboard([[Markup.button.callback('⚙️ Manage', 'oa:manage')]])).catch(() => {});
  function patchOffer(id, fn) { const l = allOffers(), o = l.find(z => z.id === id); if (!o) return null; fn(o); writeJson(OFFERS_FILE, l); return o; }
  async function watchdog() {
    for (const o of allOffers()) {
      if (o.ownerOnly) continue;
      if (o.active === false && !o.autoPaused) continue;            // আপনি নিজে বন্ধ করেছেন: ছোঁয়া হবে না
      let h; try { h = await offerHealth(o); } catch { continue; }
      if (!h.known) continue;
      const bad = o.autoPaused ? h.open : !h.open;                   // অবস্থা বদলের চিহ্ন
      if (!bad) { strikes.delete(o.id); continue; }
      const n = (strikes.get(o.id) || 0) + 1; strikes.set(o.id, n);
      if (n < 2) continue;                                           // একবারের ঝলকে নয়, দুইবার নিশ্চিত হলে
      strikes.delete(o.id);
      if (!o.autoPaused) { patchOffer(o.id, x => { x.active = false; x.autoPaused = true; x.pauseWhy = h.why; }); tell(`⏸ "${o.title}" নিজে থেকে বন্ধ হয়েছে\nকারণ: ${h.why}\nঠিক হলে নিজে থেকেই ফিরে আসবে।`); }
      else { const re = patchOffer(o.id, x => { x.active = true; delete x.autoPaused; delete x.pauseWhy; }); tell(`▶️ "${o.title}" আবার চালু হয়েছে (সব ঠিক আছে)।`); if (re) notifyWatchers(re); }
    }
  }
  setTimeout(() => watchdog().catch(() => {}), 20_000).unref?.();
  setInterval(() => watchdog().catch(() => {}), 60_000).unref?.();
  bot.command('offerstatus', async ctx => {
    if (!isOwner(ctx)) return; const l = allOffers();
    if (!l.length) return ctx.reply('কোনো অফার নেই।');
    const rows = await Promise.all(l.map(async o => {
      const [h, pool] = await Promise.all([offerHealth(o).catch(() => null), readPool(o).catch(() => null)]);
      return `${stateIcon(o)} ${o.id} — ${o.title}\n   ${!h || !h.known ? '❔ অবস্থা জানা যায়নি' : h.open ? '✅ সব ঠিক' : '⛔ ' + h.why}${o.autoPaused ? ' (অটো-বন্ধ)' : ''}${pool ? ` · পুল ${fnum(pool.value, 2)}` : ''}`;
    }));
    await ctx.reply('📋 অফার স্ট্যাটাস\n━━━━━━━━━━━━━━\n' + rows.join('\n') + '\n\n⏸ = অটো-বন্ধ · ⛔ = আপনি বন্ধ করেছেন');
  });

  // ============ অ্যাডমিন: মেইন ওয়ালেট + বোনাস কন্ট্রোল (শুধু মালিক) ============
  function shortA(a) { a = String(a || ''); return a.length > 12 ? a.slice(0, 6) + '…' + a.slice(-4) : a; }
  function bonusLabel(o) { return o.bonusPct > 0 ? `${o.bonusPct}%` : `$${Number(o.bonus ?? BONUS_USD).toFixed(2)}`; }
  function editOffer(id, fn) {       // অফার না থাকলে বিল্ট-ইন 'yibin' এর ওভাররাইড admin.json এ থাকে
    const l = allOffers(), o = l.find(z => z.id === id);
    if (o) { fn(o); writeJson(OFFERS_FILE, l); return o; }
    if (id === 'yibin') { const a = readAdmin(), y = a.yibin || {}; fn(y); y.title = 'Yibin'; a.yibin = y; writeAdmin(a); return y; }
    return null;
  }
  const curOffer = id => allOffers().find(z => z.id === id) || (id === 'yibin' ? { id, title: 'Yibin', ...(readAdmin().yibin || {}) } : null);
  const ask = new Map();   // ownerId -> { t: 'wallet' | 'bonus', id, exp }
  const ADDR1 = /^0x[a-fA-F0-9]{40}$/;
  function applyWallet(addr) {
    if (!ADDR1.test(addr) || /^0x0{40}$/i.test(addr)) throw new Error('ওয়ালেট অ্যাড্রেস ঠিক নয় (0x + ৪০ অক্ষর)');
    setAdminWallet(addr);
    const list = allOffers(); for (const o of list) o.referrer = addr; writeJson(OFFERS_FILE, list);
    return list.length;
  }
  function applyBonus(id, raw) {
    const m = /^\s*\$?\s*(\d+(?:\.\d+)?)\s*(%?)\s*$/.exec(String(raw || ''));
    if (!m) throw new Error('ফরম্যাট: 0.10 (ডলার) অথবা 40% (প্রফিটের শতাংশ)। বোনাস বন্ধ করতে 0');
    const cur = curOffer(id); if (!cur) throw new Error('অফার পাওয়া যায়নি');
    const v = Number(m[1]);
    if (m[2]) {
      if (v > 100) throw new Error('শতাংশ ১০০ এর বেশি হতে পারে না');
      if (!(Number(cur.profitUsd) > 0)) throw new Error(`শতাংশের জন্য এই অফারের প্রফিট জানা দরকার। আগে দিন: /setprofit ${id} 0.25`);
    }
    return editOffer(id, o => { if (m[2]) { o.bonusPct = v; delete o.bonus; } else { o.bonus = v; delete o.bonusPct; } });
  }
  const walletMsg = () => `💼 আপনার মেইন ওয়ালেট (সব অফারের রেফারেল/প্রফিট এখানে আসবে):\n<code>${getAdminWallet()}</code>\n\nবদলাতে: /setwallet 0x…`;
  bot.command('mywallet', ctx => { if (isOwner(ctx)) return ctx.reply(walletMsg(), { parse_mode: 'HTML' }); });
  bot.command('setwallet', async ctx => {
    if (!isOwner(ctx)) return; const a = (ctx.message.text.split(/\s+/)[1] || '').trim();
    if (!a) { ask.set(String(ctx.from.id), { t: 'wallet', exp: Date.now() + 10 * 60_000 }); return ctx.reply('💼 নতুন মেইন ওয়ালেট অ্যাড্রেস পাঠান (বাতিল: /cancel)'); }
    try { const n = applyWallet(a); await ctx.reply(`✅ মেইন ওয়ালেট সেট হয়েছে। ${n}টি অফারে বসানো হয়েছে।\n\n⚠️ আগের অ্যাড্রেসে যারা ইতিমধ্যে মিন্ট করেছে তাদের ওয়ালেট পুরনো রেফারারের নিচেই থাকবে।`); }
    catch (e) { await ctx.reply('❌ ' + e.message); }
  });
  bot.command('setbonus', async ctx => {
    if (!isOwner(ctx)) return; const [, id, v] = ctx.message.text.split(/\s+/);
    if (!id || v === undefined) return ctx.reply('ব্যবহার: /setbonus <offer-id> <0.10 বা 40%>\nবোনাস কেটে দিতে: /setbonus <offer-id> 0');
    try { const o = applyBonus(id, v); await ctx.reply(`✅ ${o.title}: ইউজার বোনাস = ${bonusLabel(o)}`); } catch (e) { await ctx.reply('❌ ' + e.message); }
  });
  bot.command('setprofit', async ctx => {
    if (!isOwner(ctx)) return; const [, id, v] = ctx.message.text.split(/\s+/); const n = Number(v);
    if (!id || !(n >= 0)) return ctx.reply('ব্যবহার: /setprofit <offer-id> <ডলার, যেমন 0.25>');
    const o = editOffer(id, x => { x.profitUsd = n; }); await ctx.reply(o ? `✅ ${o.title}: প্রফিট = $${n.toFixed(2)}` : 'অফার পাওয়া যায়নি');
  });
  bot.action('oa:wl', async ctx => {
    await ctx.answerCbQuery().catch(() => {}); if (!isOwner(ctx)) return;
    ask.set(String(ctx.from.id), { t: 'wallet', exp: Date.now() + 10 * 60_000 });
    await ctx.reply(walletMsg() + '\n\nনতুন অ্যাড্রেস পাঠান (বাতিল: /cancel)', { parse_mode: 'HTML' });
  });
  bot.action(/^oa:bn:([\w-]+)$/, async ctx => {
    await ctx.answerCbQuery().catch(() => {}); if (!isOwner(ctx)) return;
    const o = curOffer(ctx.match[1]); if (!o) return;
    ask.set(String(ctx.from.id), { t: 'bonus', id: o.id, exp: Date.now() + 10 * 60_000 });
    await ctx.reply(`🎁 ${o.title}\nএখন বোনাস: ${bonusLabel(o)}\n\nনতুন বোনাস পাঠান: 0.10 (ডলার) অথবা 40% (প্রফিটের শতাংশ)\nবোনাস কেটে দিতে: 0   (বাতিল: /cancel)`);
  });
  bot.command('cancel', async (ctx, next) => { if (isOwner(ctx) && ask.delete(String(ctx.from.id))) return ctx.reply('❌ বাতিল।'); return next(); });
  bot.on('text', async (ctx, next) => {
    if (!isOwner(ctx)) return next();
    const k = String(ctx.from.id), a = ask.get(k); if (!a) return next();
    const tx = (ctx.message.text || '').trim();
    if (Date.now() > a.exp || isMenuText(tx) || tx.startsWith('/')) { ask.delete(k); return next(); }
    ask.delete(k);
    try {
      if (a.t === 'wallet') { const n = applyWallet(tx); return ctx.reply(`✅ মেইন ওয়ালেট সেট হয়েছে: ${tx}\n${n}টি অফারে বসানো হয়েছে।`); }
      const o = applyBonus(a.id, tx); return ctx.reply(`✅ ${o.title}: ইউজার বোনাস = ${bonusLabel(o)}`);
    } catch (e) { return ctx.reply('❌ ' + e.message); }
  });

  return { allOffers, writeJson, OFFERS_FILE, publish, previewText, readPool, poolLine: (pool, live = true) => liveHub.line(pool, null, live), startLive: (ctx, msg, o, lines, idx, kb, pool) => liveHub.start(ctx, msg, o, lines, idx, kb, pool, { readPool, sanitize }), analyze };
}

return { liveHub, installOfferAdmin };
})();

for (const f of ['.env', '/home/container/.env', '/root/.env']) { try { process.loadEnvFile(f); } catch {} }
if (!process.env.BOT_TOKEN) { try { const fs2 = await import('node:fs'); for (const f of ['.env', '/home/container/.env', '/root/.env']) { try { for (const line of fs2.readFileSync(f, 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, ''); } } catch {} } } catch {} }
const { OWNER_ID, RPC_URL } = process.env; const MAX_BNB = String(Math.max(Number(process.env.MAX_BNB)||0, 0.3));
const BOT_TOKEN = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
if (!BOT_TOKEN || !OWNER_ID || !RPC_URL) throw new Error('Fill .env');
if (!process.env.OWNER_REFERRER) throw new Error('OWNER_REFERRER is required');
const OWNER_REFERRER = process.env.OWNER_REFERRER;
const ADMIN_FILE = process.env.DATA_DIR ? path.join(process.env.DATA_DIR,'admin.json') : path.resolve('admin.json'); try{fs.mkdirSync(path.dirname(ADMIN_FILE),{recursive:true})}catch{}
const readAdmin = () => { try { return JSON.parse(fs.readFileSync(ADMIN_FILE, 'utf8')) || {}; } catch { return {}; } };
const writeAdmin = o => { const tmp = ADMIN_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(o, null, 2)); fs.renameSync(tmp, ADMIN_FILE); };
const getAdminWallet = () => { const w = readAdmin().adminWallet; return /^0x[a-fA-F0-9]{40}$/.test(w || '') ? w : OWNER_REFERRER; };
const setAdminWallet = addr => writeAdmin({ ...readAdmin(), adminWallet: addr });

const run = promisify(execFile);
let telegramOpts = {};
if (process.env.https_proxy || process.env.HTTPS_PROXY) {
  const { HttpsProxyAgent } = await import('https-proxy-agent');
  telegramOpts = { telegram: { agent: new HttpsProxyAgent(process.env.https_proxy || process.env.HTTPS_PROXY) } };
}
const bot = new Telegraf(BOT_TOKEN, { handlerTimeout: 600_000, ...telegramOpts });
bot.use(liveHub.middleware);  // ইউজার কিছু চাপলেই লাইভ-পুল টিকার থামে
const provider = new ethers.JsonRpcProvider(RPC_URL, 56, { staticNetwork: ethers.Network.from(56), batchStallTime: 0 });  // চেইন আইডি বারবার চেক/ব্যাচ-অপেক্ষা নেই = প্রতি কলে কম দেরি
provider.pollingInterval = 100;
const addrCache = new Map();
const BAW = path.resolve('node_modules/.bin/baw');
const BAW_JS = path.resolve('node_modules/@binance/agentic-wallet/dist/index.js');
// হোস্টের /data ফোল্ডার ডিপ্লয় করলেও মুছে না
const DATA = path.resolve(process.env.DATA_DIR || (fs.existsSync('/data') ? '/data/wallets' : 'data'));
fs.mkdirSync(DATA, { recursive: true });


// SQLite storage (migrates old ledger.json once, never loses data)
const DB_FILE = path.join(DATA, 'bot.db');
const BACKUP_DIR = path.join(DATA, 'backups');
fs.mkdirSync(BACKUP_DIR, { recursive: true });
const listBackups = () => fs.readdirSync(BACKUP_DIR).filter(f => /^bot-.*\.db$/.test(f)).sort();
// bot.db হারিয়ে গেলে সর্বশেষ ব্যাকআপ থেকে আগে ফেরত আনো (ব্যালেন্স কখনো শূন্য থেকে শুরু হবে না)
let dbWasMissing = false;
if (!fs.existsSync(DB_FILE) && listBackups().length) {
  dbWasMissing = true;
  fs.copyFileSync(path.join(BACKUP_DIR, listBackups().at(-1)), DB_FILE);
  console.warn('bot.db was missing: restored from latest backup');
}
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
db.exec(`CREATE TABLE IF NOT EXISTS ledger(uid TEXT PRIMARY KEY, bonus REAL DEFAULT 0);
CREATE TABLE IF NOT EXISTS worked(uid TEXT, wallet TEXT, PRIMARY KEY(uid, wallet));
CREATE TABLE IF NOT EXISTS withdraws(id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, addr TEXT, amount REAL, status TEXT DEFAULT 'pending', at INTEGER);
CREATE TABLE IF NOT EXISTS bot_msgs(chat_id TEXT, msg_id INTEGER, at INTEGER);
CREATE TABLE IF NOT EXISTS user_tokens(uid TEXT, addr TEXT, PRIMARY KEY(uid, addr));
CREATE TABLE IF NOT EXISTS bonus_done(uid TEXT, wallet TEXT, offer_id TEXT DEFAULT 'yibin', PRIMARY KEY(uid, wallet, offer_id));
CREATE TABLE IF NOT EXISTS notif_off(uid TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS offer_watch(uid TEXT, offer_id TEXT, PRIMARY KEY(uid, offer_id));
CREATE TABLE IF NOT EXISTS done_log(uid TEXT, wallet TEXT, offer_id TEXT, at INTEGER);
CREATE TABLE IF NOT EXISTS user_seen(uid TEXT PRIMARY KEY, first_at INTEGER, last_at INTEGER);
CREATE TABLE IF NOT EXISTS activity_log(uid TEXT, kind TEXT, at INTEGER);
CREATE INDEX IF NOT EXISTS idx_activity_at ON activity_log(at);
CREATE TABLE IF NOT EXISTS chat_seen(chat_id TEXT PRIMARY KEY, at INTEGER);
CREATE TABLE IF NOT EXISTS tx_msgs(chat_id TEXT, msg_id INTEGER, del_at INTEGER);`);
try { const cols = db.prepare('PRAGMA table_info(bonus_done)').all().map(c => c.name);
  if (!cols.includes('offer_id')) { db.exec(`BEGIN; CREATE TABLE bonus_done_new(uid TEXT, wallet TEXT, offer_id TEXT DEFAULT 'yibin', PRIMARY KEY(uid, wallet, offer_id));
    INSERT OR IGNORE INTO bonus_done_new(uid, wallet, offer_id) SELECT uid, wallet, 'yibin' FROM bonus_done;
    DROP TABLE bonus_done; ALTER TABLE bonus_done_new RENAME TO bonus_done; COMMIT;`); } } catch { try { db.exec('ROLLBACK'); } catch {} }
try { const old = JSON.parse(fs.readFileSync(path.join(DATA, 'ledger.json'), 'utf8'));
  for (const [u, v] of Object.entries(old)) { db.prepare('INSERT OR IGNORE INTO ledger(uid, bonus) VALUES(?, ?)').run(u, v.bonusUsd || 0);
    for (let i = 0; i < (v.walletsWorked || 0); i++) db.prepare('INSERT OR IGNORE INTO worked(uid, wallet) VALUES(?, ?)').run(u, 'legacy-' + i); }
} catch {}

// ===== Balance protection: ইউজারের ব্যালেন্স আপডেট/রিস্টার্টে কখনো হারাবে না =====
// ledger/worked/bonus_done/withdraws এর কোনো রো কোডে ডিলিট করা হয় না; শুধু ব্যাকআপ থেকে "যা নেই তা" ফেরত আনা হয়, আগের ব্যালেন্স ওভাররাইট হয় না।
const SAFE_TABLES = { ledger: 'uid,bonus', worked: 'uid,wallet', bonus_done: 'uid,wallet,offer_id', withdraws: 'id,uid,addr,amount,status,at' };
function mergeMissing(file) {
  db.prepare('ATTACH DATABASE ? AS src').run(file);
  try {
    const has = new Set(db.prepare("SELECT name FROM src.sqlite_master WHERE type='table'").all().map(r => r.name));
    let lower = [];
    if (has.has('ledger')) lower = db.prepare('SELECT s.uid, s.bonus AS old, COALESCE(m.bonus,0) AS now FROM src.ledger s LEFT JOIN main.ledger m ON m.uid=s.uid WHERE s.bonus > COALESCE(m.bonus,0)').all();
    const added = {};
    for (const [t, cols] of Object.entries(SAFE_TABLES)) {
      if (!has.has(t)) continue;
      try { added[t] = db.prepare(`INSERT OR IGNORE INTO main.${t}(${cols}) SELECT ${cols} FROM src.${t}`).run().changes; }
      catch (e) { added[t] = 'skip: ' + e.message; }
    }
    return { added, lower };
  } finally { db.exec('DETACH DATABASE src'); }
}
function makeBackup(tag = 'auto') {
  const f = path.join(BACKUP_DIR, `bot-${new Date().toISOString().replace(/[:.]/g, '-')}-${tag}.db`);
  db.exec(`VACUUM INTO '${f.replace(/'/g, "''")}'`);
  for (const old of listBackups().slice(0, -60)) fs.rmSync(path.join(BACKUP_DIR, old), { force: true });
  return f;
}
const ledgerSig = () => JSON.stringify(db.prepare('SELECT uid,bonus FROM ledger ORDER BY uid').all()) + '|' + db.prepare('SELECT COUNT(*) c FROM withdraws').get().c;
let restoredAtStart = 0;
try {  // স্টার্টআপে: সর্বশেষ ব্যাকআপে থাকা কিন্তু এখন নেই এমন ইউজার ফেরত আনো
  const latest = listBackups().at(-1);
  if (latest) { const r = mergeMissing(path.join(BACKUP_DIR, latest)); restoredAtStart = Number(r.added.ledger) || 0;
    if (restoredAtStart) console.warn(`Restored ${restoredAtStart} missing balance rows from ${latest}`); }
} catch (e) { console.error('startup restore', e.message); }
try { makeBackup('start'); } catch (e) { console.error('backup', e.message); }
let lastSig = ledgerSig(), lastSent = 0;
let backupTimer = null;  // ব্যালেন্স বদলের ৫ সেকেন্ড পরে নিজে থেকে ব্যাকআপ (পরপর বদল হলে একবারই)
function scheduleBackup() {
  clearTimeout(backupTimer);
  backupTimer = setTimeout(() => { sendBackup(true).catch(e=>console.error('backup',e.message)); }, 5000);
  backupTimer.unref?.();
}
async function sendBackup(force = false, note = '') {
  try {
    const sig = ledgerSig();
    if (!force && sig === lastSig && Date.now() - lastSent < 24 * 3600_000) return;
    const f = makeBackup('tg');
    const t = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(bonus),0) total FROM ledger').get();
    await bot.telegram.sendDocument(OWNER_ID, { source: f, filename: 'bot.db' },
      { caption: `💾 Balance backup\nUsers: ${t.n}\nTotal balance: $${Number(t.total).toFixed(2)}${note}` });
    lastSig = sig; lastSent = Date.now();
  } catch (e) { console.error('backup send', e.message); }
}
setInterval(() => { try { const sig = ledgerSig(); if (sig !== lastSig) { makeBackup('auto'); } } catch (e) { console.error('backup', e.message); } }, 30 * 60_000);
// backup auto-sent to owner only, never to users; owner can send bot.db back to restore
async function startupReport() {
  const t = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(bonus),0) total FROM ledger').get();
  let note = restoredAtStart ? `\n♻️ Restored ${restoredAtStart} missing balance rows from backup` : '';
  if (dbWasMissing) note += '\n♻️ bot.db was missing: whole database restored from the latest backup';
  if (!process.env.DATA_DIR && !fs.existsSync('/data')) note += `\n⚠️ Data is stored inside the project folder (${DATA}). An update can wipe it. Set DATA_DIR to a persistent folder.`;
  console.log('Bot started', note);
}

// ===== Permanent data channel: encrypted state pinned in owner's private Telegram channel =====
let DATA_CHANNEL_ID = process.env.DATA_CHANNEL_ID || (()=>{try{return fs.readFileSync(path.join(DATA,'data-channel.txt'),'utf8').trim()}catch{return ''}})();
const stateKey = crypto.createHash('sha256').update(String(BOT_TOKEN)).digest();
function collectStateFiles(){
  const files={};
  const add=(rel,abs)=>{try{const st=fs.statSync(abs);if(st.isFile()&&st.size<5_000_000)files[rel]=fs.readFileSync(abs).toString('base64')}catch{}};
  add('offers.json', path.join(DATA,'offers.json'));
  add('admin.json', path.join(DATA,'admin.json'));
  try{const f=makeBackup('state');add('bot.db',f)}catch{}
  const walk=d=>{let es=[];try{es=fs.readdirSync(d,{withFileTypes:true})}catch{return}
    for(const e of es){const abs=path.join(d,e.name);const rel=path.relative(DATA,abs);
      if(rel.startsWith('backups'))continue;
      if(e.isDirectory())walk(abs);
      else if(/(session\.json|\.connected)$/.test(e.name))add(rel,abs);}};
  walk(DATA);
  return files;
}
let lastStateHash='';
async function uploadStateToChannel(force=false){
  if(!DATA_CHANNEL_ID)return false;
  try{
    const payload=JSON.stringify({at:Date.now(),files:collectStateFiles()});
    const hash=crypto.createHash('sha256').update(payload).digest('hex');
    if(!force&&hash===lastStateHash)return true;
    const iv=crypto.randomBytes(12);
    const cipher=crypto.createCipheriv('aes-256-gcm',stateKey,iv);
    const enc=Buffer.concat([cipher.update(payload,'utf8'),cipher.final()]);
    const blob=JSON.stringify({v:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:enc.toString('base64')});
    const msg=await bot.telegram.sendDocument(DATA_CHANNEL_ID,{source:Buffer.from(blob),filename:'broopay-state.enc'},{caption:'🔐 Broopay permanent data backup'});
    await bot.telegram.pinChatMessage(DATA_CHANNEL_ID,msg.message_id,{disable_notification:true}).catch(()=>{});
    lastStateHash=hash;
    console.log('state backup pinned in data channel');
    return true;
  }catch(e){console.error('state backup failed',e.message);return false}
}
async function restoreStateFromChannel(){
  if(!DATA_CHANNEL_ID)return false;
  try{
    const chat=await bot.telegram.getChat(DATA_CHANNEL_ID);
    const doc=chat.pinned_message?.document;
    if(!doc)return false;
    const link=await bot.telegram.getFileLink(doc.file_id);
    const res=await fetch(link.href||link);
    const blob=JSON.parse(await res.text());
    const decipher=crypto.createDecipheriv('aes-256-gcm',stateKey,Buffer.from(blob.iv,'base64'));
    decipher.setAuthTag(Buffer.from(blob.tag,'base64'));
    const payload=JSON.parse(Buffer.concat([decipher.update(Buffer.from(blob.data,'base64')),decipher.final()]).toString('utf8'));
    for(const [rel,b64] of Object.entries(payload.files||{})){
      if(rel.includes('..'))continue;
      if(rel==='bot.db'){const tmp=path.join(DATA,'restore-state.db');fs.writeFileSync(tmp,Buffer.from(b64,'base64'));try{mergeMissing(tmp)}catch(e){console.error('merge restore',e.message)}continue}
      const abs=path.join(DATA,rel);fs.mkdirSync(path.dirname(abs),{recursive:true});
      if(!fs.existsSync(abs)||rel==='offers.json'||rel==='admin.json')fs.writeFileSync(abs,Buffer.from(b64,'base64'));
    }
    console.log('state restored from data channel');
    return true;
  }catch(e){console.error('state restore failed',e.message);return false}
}

function mergeSeedOffers(){ // নতুন seed offer পুরনো DATA offers-এ যোগ হয়; admin-এর bonus/active থাকে
  try{ const seed=JSON.parse(fs.readFileSync(path.resolve('offers.json'),'utf8')); const file=path.join(DATA,'offers.json');
    let cur=[]; try{cur=JSON.parse(fs.readFileSync(file,'utf8'))}catch{}
    if(!Array.isArray(cur))cur=[];
    for(const so of seed){ const ex=cur.find(o=>o.id===so.id);
      if(!ex)cur.push(so); else Object.assign(ex,{...so,bonus:ex.bonus??so.bonus,active:ex.active??so.active}); }
    fs.mkdirSync(DATA,{recursive:true}); fs.writeFileSync(file,JSON.stringify(cur,null,2));
    console.log('seed offers merged:',cur.map(o=>o.id).join(','));
  }catch(e){console.error('seed merge',e.message)}
}
bot.on('my_chat_member',async ctx=>{
  try{const chat=ctx.myChatMember?.chat;const status=ctx.myChatMember?.new_chat_member?.status;
    if(chat&&(status==='administrator'||status==='member')){
      fs.writeFileSync(path.join(DATA,'data-channel.txt'),String(chat.id));
      DATA_CHANNEL_ID=String(chat.id); uploadStateToChannel(true).catch(()=>{}); await bot.telegram.sendMessage(OWNER_ID,'✅ Data channel connected: '+(chat.title||chat.id)+'\nChannel ID: '+chat.id+'\nএই ID-টা DATA_CHANNEL_ID হিসাবে সেট করলেই wallet আর balance permanent থাকবে।').catch(()=>{});
    }}catch(e){console.error('my_chat_member',e.message)}
});
setInterval(()=>{uploadStateToChannel().catch(()=>{})},60_000).unref?.();

const ledgerOf = u => { const r = db.prepare('SELECT bonus FROM ledger WHERE uid=?').get(String(u));
  const w = db.prepare('SELECT COUNT(*) c FROM worked WHERE uid=?').get(String(u));
  return { bonusUsd: r ? r.bonus : 0, walletsWorked: w.c }; };

// একসাথে সব-অথবা-কিছুই-না: ব্যালেন্স বদল আর রেকর্ড লেখা মাঝপথে ক্র্যাশ করলেও টাকা হারাবে না
function dbTx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}
// শেষ ভরসা: কোনো অপ্রত্যাশিত এরর এলে বট ক্র্যাশ করবে না
process.on('unhandledRejection', e => console.error('unhandledRejection', e));
process.on('uncaughtException', e => console.error('uncaughtException', e));

const busy = new Set();      // একই Walletে একসাথে দুই কাজ নয়
const pending = new Map();   // একবার ব্যবহারযোগ্য কনফার্ম বাটন
const online = new Map();
const sessCache = new Map();    // wallet session status cache (key -> {ok, at})
const sessInflight = new Map();
const names = new Map();     // Walletের এজেন্ট আইডি
const connecting = new Set();

// প্রতিটি ইউজারের আলাদা Wallet ফোল্ডার; মালিকের পুরনো Wallet আগের জায়গাতেই
const userDir = uid => String(uid) === OWNER_ID ? DATA : path.join(DATA, 'users', String(uid));
// ওয়ালেট তখনই গোনা হয় যখন Binance "CONNECTED" বলেছে (শুধু session ফাইল থাকা যথেষ্ট নয়)
const okFile = (u, s) => path.join(userDir(u), `w${s}`, '.connected');
const isReal = (u, s) => fs.existsSync(okFile(u, s));
const markReal = (u, s) => fs.writeFileSync(okFile(u, s), '1');
const slotsOf = uid => { const d = userDir(uid); fs.mkdirSync(d, { recursive: true });
  return fs.readdirSync(d).filter(x => /^w\d+$/.test(x)).map(x => Number(x.slice(1))).sort((a, b) => a - b); };
const uid = () => als.getStore() || OWNER_ID;
const key = s => uid() + ':' + s;
const qrCache = new Map(); // uid -> {slot, at, promise} আগেই তৈরি QR, স্লট দখল করে না
// ফোল্ডারের নম্বর স্থায়ী (রিনেম নেই); স্ক্রিনের নম্বর = সংযুক্ত ওয়ালেটের তালিকায় অবস্থান
function compactSlots() {}
const nextSlot = u => Math.max(0, ...slotsOf(u)) + 1;   // নতুন ওয়ালেট সবসময় সবার শেষে
const wNum = s => slots().filter(x => x < Number(s)).length + 1;
const slots = () => { compactSlots(); const pre = qrCache.get(uid())?.slot; return slotsOf(uid()).filter(s => s !== pre && !connecting.has(key(s)) && sessCache.get(key(s))?.ok !== false && isReal(uid(), s)); };

// প্রতিটি Walletের আলাদা HOME, তাই আলাদা সেশন
const NET_ERR = /socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|fetch failed|network/i;
const netHint = m => NET_ERR.test(m) ? 'Server cannot reach Binance (' + String(m).slice(0, 80) + '). Use a server in a supported region or set https_proxy in the panel variables.' : String(m);
// কাঁচা এরর (JSON/টেকনিক্যাল) → ছোট, বন্ধুর মতো মেসেজ। কখনো ভয়ের কিছু দেখায় না।
function humanError(e, extra = '') {
  const raw = String(e?.message ?? e ?? '').trim();
  let inner = raw, parsed = false;
  const j0 = raw.indexOf('{');
  if (j0 >= 0) { try { const j = JSON.parse(raw.slice(j0)); const er = j.error ?? j; inner = [er?.message, er?.name, typeof er === 'string' ? er : ''].filter(Boolean).join(' '); parsed = true; } catch {} }
  const x = inner.toLowerCase(), has = re => re.test(x);
  if (has(/insufficient funds|insufficient (bnb )?balance for gas|gas required exceeds|not enough bnb|gas \* price/))
    return `⛽ Not enough BNB for the network fee.\nAdd a little BNB to this wallet (about 0.002 BNB is enough) and try again.${extra}`;
  if (has(/user (rejected|denied|cancel)|rejected by user|request (was )?(rejected|denied)|declined/))
    return '🚫 The request was rejected in the Binance app. Nothing was sent.';
  if (has(/session (has )?(expired|ended|invalid)|unauthori[sz]ed|not (logged|signed) in|re-?authenticat|not_connected|not connected|login required/))
    return '🔐 This wallet session has ended.\nDisconnect the wallet and connect it again.';
  if (NET_ERR.test(inner)) return '🌐 Network problem. Please try again in a moment.';
  if (has(/timeout|timed out/)) return '⏱️ This took too long. Check the wallet balance, then try again.';
  if (has(/rate limit|too many requests|\b429\b/)) return '⏳ Too many requests. Wait a few seconds and try again.';
  if (has(/insufficient_output_amount|slippage|too little received|k: ?locked|pancakerouter: ?insufficient/))
    return '📉 The price moved while swapping, so it was stopped to protect you. Nothing was lost. Try again.';
  if (has(/transfer_failed|transfer amount exceeds|exceeds balance|transferhelper/))
    return '⚠️ The token transfer was refused (balance too low, or the token blocks this trade). Try a smaller amount.';
  if (has(/nonce|replacement transaction|underpriced|already known/))
    return '🔁 Another transaction is still pending on this wallet. Wait a minute and try again.';
  if (has(/sold ?out|pool (is )?(empty|finished|exhausted|ended)|no (more )?(supply|shares|quota)|supply (exceeded|reached)|cap (reached|exceeded)|max(imum)? (supply|mint|per)|exceeds (max|limit)|limit (reached|exceeded)/))
    return '🏁 The reward pool / supply is finished or your limit is reached, so the offer is full now. Nothing was spent.';
  if (has(/sale (is |has )?(not (yet )?(started|live|open)|ended|closed|paused)|offer (is )?(closed|ended|paused)|not (yet )?(started|live)\b|\bpaused\b/) && !has(/session|wallet/))
    return '⏸ The offer is not open right now (not started, paused or ended). Nothing was spent.';
  if (has(/not eligible|whitelist|not allowed|not registered|invalid referr|referrer/))
    return '🚫 This wallet is not eligible for the offer (registration, whitelist or referral rule). Nothing was spent.';
  if (has(/execution reverted|call_exception|cannot estimate gas|unpredictable_gas_limit|revert/))
    return '⚠️ The blockchain would reject this transaction, so nothing was sent. Try a smaller amount or try again later.';
  const fail = /transaction failed: (0x[0-9a-fA-F]{64})/i.exec(raw);
  if (fail) return `❌ The transaction failed on the blockchain.\nhttps://bscscan.com/tx/${fail[1]}`;
  if (has(/no transaction hash/)) return '⏳ The wallet did not confirm the transaction. Check the Binance app before trying again.';
  if (has(/service_error|internal (server )?error|server error|bad gateway|service unavailable|\b50[0234]\b/))
    return '🛠️ The service is busy right now. Please try again shortly.';
  if (parsed || j0 >= 0) return `⚠️ Something went wrong. Please try again.${inner ? '\n(' + inner.replace(/[{}"\n]+/g, ' ').trim().slice(0, 90) + ')' : ''}`;
  return raw.slice(0, 250) || '⚠️ Something went wrong. Please try again.';
}
async function bawOnce(ownerUid, slot, args) {
  const env = { PATH: process.env.PATH, HOME: path.join(userDir(ownerUid), `w${slot}`) };
  let hasProxy = false;
  for (const k of ['http_proxy','https_proxy','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','all_proxy','NO_PROXY','no_proxy','NODE_EXTRA_CA_CERTS','NODE_USE_ENV_PROXY']) if (process.env[k]) { env[k] = process.env[k]; if (/proxy/i.test(k) && !/no_proxy|NODE_USE/i.test(k)) hasProxy = true; }
  if (hasProxy) env.NODE_USE_ENV_PROXY = '1';  // baw (Node) প্রক্সি মানবে
  try {
    const { stdout } = await run(process.execPath, [BAW_JS, ...args, '--json'], { env, timeout: 60_000 });
    const out = JSON.parse(stdout);
    if (out.success === false) throw new Error(JSON.stringify(out.error ?? out));
    return out;
  } catch (e) {
    throw new Error((e.stdout || e.stderr || e.message || '').toString().slice(0, 500) || e.message);
  }
}
async function baw(ownerUid, slot, ...args) {
  if (args[0] === 'auth') { addrCache.delete(ownerUid + ':' + slot); if (addrDisk[ownerUid + ':' + slot]) { delete addrDisk[ownerUid + ':' + slot]; saveAddrDisk(); } }
  // শুধু নিরাপদ কমান্ড রিট্রাই হয়; contract-call execute কখনো নয় (ডাবল খরচ ঠেকাতে)
  const retry = (args[0] === 'auth' && args[1] === 'signin') || args[0] === 'wallet' || (args[0] === 'contract-call' && args[1] === 'preview');
  for (let i = 0; ; i++) {
    try { return await bawOnce(ownerUid, slot, args); }
    catch (e) { if (!retry || i >= 2 || !NET_ERR.test(e.message)) throw e; await new Promise(r => setTimeout(r, 1500 * (i + 1))); }
  }
}

function find(obj, key) {
  if (!obj || typeof obj !== 'object') return;
  if (obj[key] !== undefined) return obj[key];
  for (const v of Object.values(obj)) {
    const r = find(v, key);
    if (r !== undefined) return r;
  }
}

const connected = async s =>
  JSON.stringify(await baw(uid(), s, 'wallet', 'status')).includes('"CONNECTED"');

// সেশন চেক: ৬০ সেকেন্ড ক্যাশ + একই সময়ের একাধিক চেক একটাই হয় (baw প্রসেস কমে = বট দ্রুত)
// ফলাফল: true = সংযুক্ত, false = নিশ্চিতভাবে বিচ্ছিন্ন, null = নেটওয়ার্ক সমস্যায় জানা যায়নি (তখন ওয়ালেট কখনো মোছা হয় না)
async function sessionState(s, maxAge = 60_000) {
  const k = key(s), c = sessCache.get(k);
  if (c && Date.now() - c.at < maxAge) return c.ok;
  if (sessInflight.has(k)) return sessInflight.get(k);
  const p = (async () => {
    try { const ok = await connected(s); sessCache.set(k, { ok, at: Date.now() }); return ok; }
    catch { return null; }
    finally { sessInflight.delete(k); }
  })();
  sessInflight.set(k, p);
  return p;
}
async function pruneDead(list) {
  await Promise.all(list.map(async s => {
    if (busy.has(key(s)) || connecting.has(key(s)) || qrCache.get(uid())?.slot === s) return;
    if (await sessionState(s) === false) { fs.rmSync(path.join(userDir(uid()), `w${s}`), { recursive: true, force: true }); sessCache.delete(key(s)); }
  }));
  compactSlots();
}

// ওয়ালেট ঠিকানা কখনো বদলায় না: ডিস্কে রাখলে রিস্টার্টের পরও baw চালাতে হয় না (নতুন auth হলে মুছে যায়)
const ADDR_FILE = path.join(DATA, 'addr-cache.json');
let addrDisk = {}; try { addrDisk = JSON.parse(fs.readFileSync(ADDR_FILE, 'utf8')); } catch {}
let addrSaveT = null;
const saveAddrDisk = () => { clearTimeout(addrSaveT); addrSaveT = setTimeout(() => { try { fs.writeFileSync(ADDR_FILE + '.tmp', JSON.stringify(addrDisk)); fs.renameSync(ADDR_FILE + '.tmp', ADDR_FILE); } catch {} }, 1500); addrSaveT.unref?.(); };
const addrInflight = new Map();
async function address(s) {
  const k = key(s);
  if (addrCache.has(k)) return addrCache.get(k);
  const d = addrDisk[k];
  if (d && fs.existsSync(path.join(userDir(uid()), `w${s}`, '.baw', 'session.json'))) { addrCache.set(k, d); return d; }
  if (addrInflight.has(k)) return addrInflight.get(k);
  const p = (async () => {
    try {
      const m = JSON.stringify(await baw(uid(), s, 'wallet', 'address')).match(/0x[a-fA-F0-9]{40}/);
      if (!m) throw new Error('Wallet address not found');
      addrCache.set(k, m[0]); addrDisk[k] = m[0]; saveAddrDisk();
      return m[0];
    } finally { addrInflight.delete(k); }
  })();
  addrInflight.set(k, p); return p;
}

// ভাষা: বাংলা / English
const langFile = path.join(DATA, 'lang.json');
const langs = () => { try { return JSON.parse(fs.readFileSync(langFile, 'utf8')); } catch { return {}; } };
const getLang = ctx => 'en';
const setLang = (ctx, l) => { const d = langs(); d[ctx.from?.id] = l; fs.writeFileSync(langFile, JSON.stringify(d)); };
const T = {
  bn: { noOffer: '🚀 Pick your task\n━━━━━━━━━━━━━━\nবর্তমানে কোনো অফার নেই।\nচলমান অফার: ০টি', pick: '🚀 Pick your task\n━━━━━━━━━━━━━━\nচলমান অফার:', slots: 'স্লট বাকি', minting: 'মিন্টিং বাকি', minted: 'মিন্ট হয়েছে', cost: 'মিন্ট করতে লাগবে', bonus: 'বোনাস', needWallet: 'মিন্ট করতে আগে Wallet কানেক্ট করুন।', lowBal: 'Walletে পর্যাপ্ত ব্যালেন্স নেই।', allOffers: '⬅️ সব অফার', offerLink: '🔗 অফার লিঙ্ক', welcome: '𝓦𝓮𝓵𝓬𝓸𝓶𝓮', pickWallet: 'Wallet বেছে নিন:', noWallet: 'কোনো Wallet কানেক্ট করা নেই। আগে Wallet কানেক্ট করুন।', balance: 'আপনার ব্যালেন্স', bonusBal: 'বোনাস ব্যালেন্স', walletsWorked: 'মোট Walletে কাজ', withdraw: '📤 আমার Walletে উইথড্র', history: '🕘 হিস্ট্রি', noTx: 'এখনো কোনো লেনদেন নেই।', leaderboard: 'এখনো কোনো ওয়ার্কার নেই। অফার শেষ করলে এখানে নাম উঠবে।', connectWallet: '🔗 Wallet কানেক্ট', refresh: '🔄 রিফ্রেশ', back: '⬅️ পেছনে', comingSoon: '🆕 নতুন অফার আসছে', moreDrops: '⭐ নতুন ড্রপ এখানেই আগে আসবে', myWallets: 'আমার Walletসমূহ', totalConnected: 'মোট কানেক্ট করা Wallet', transfer: '🔁 ক্রিপ্টো পাঠান', disconnect: '🔌 Disconnect', settings: '⚙️ সেটিংস', language: '🌐 ভাষা', connectAnother: '🆕 আরেকটা অ্যাকাউন্ট কানেক্ট', close: '❌ বন্ধ', use: 'ব্যবহার', wallet: 'Wallet' },
  en: { noOffer: '🚀 Pick your task\n━━━━━━━━━━━━━━\nNo offers right now.\nRunning offers: 0', pick: '🚀 Pick your task\n━━━━━━━━━━━━━━\nRunning offers:', slots: 'slots left', minting: 'minting left', minted: 'minted', cost: 'Mint cost', bonus: 'Bonus', needWallet: 'Connect a wallet first to mint.', lowBal: 'Not enough balance in wallet.', allOffers: '⬅️ All offers', offerLink: '🔗 Offer link', welcome: '𝓦𝓮𝓵𝓬𝓸𝓶𝓮', pickWallet: 'Pick a wallet:', noWallet: 'No wallet connected. Connect a wallet first.', balance: 'Your balance', bonusBal: 'Bonus balance', walletsWorked: 'Total wallets worked', withdraw: '📤 Withdraw to My Wallet', history: '🕘 History', noTx: 'No transactions yet.', leaderboard: 'No workers yet. Finish an offer to appear here.', connectWallet: '🔗 Connect wallet', refresh: '🔄 Refresh', back: '⬅️ Back', comingSoon: '🔜 New offer coming soon', moreDrops: '⭐ More drops land here first', myWallets: 'My Wallets', totalConnected: 'Total connected wallets', transfer: '🔁 Transfer Crypto', disconnect: '🔌 Disconnect', settings: '⚙️ Settings', language: '🌐 Language', connectAnother: '🆕 Connect Another Account', close: '❌ Close', use: 'Use', wallet: 'Wallet' },
};
const t = ctx => T[getLang(ctx)];

const label = s => names.has(key(s)) ? `Wallet ${wNum(s)} (${names.get(key(s))})` : `Wallet ${wNum(s)}`;

const NAME_FILE = path.join(DATA, 'name-cache.json');
let nameDisk = {}; try { nameDisk = JSON.parse(fs.readFileSync(NAME_FILE, 'utf8')); } catch {}
for (const [k, v] of Object.entries(nameDisk)) names.set(k, v);
let nameSaveT = null;
const saveNames = () => { clearTimeout(nameSaveT); nameSaveT = setTimeout(() => { try { fs.writeFileSync(NAME_FILE + '.tmp', JSON.stringify(Object.fromEntries(names))); fs.renameSync(NAME_FILE + '.tmp', NAME_FILE); } catch {} }, 1000); nameSaveT.unref?.(); };
async function loadName(s) {
  try {
    const m = JSON.stringify(await baw(uid(), s, 'wallet', 'agent-id')).match(/[\p{L}\p{N}_-]+\.ai\b/u);
    if (m) { names.set(key(s), m[0]); saveNames(); }
  } catch (e) { console.error(s, e.message); }
}



const menu = () => Markup.inlineKeyboard([
  ...slots().map(s => [Markup.button.callback(`👛 Use ${label(s)}`, `mw:${s}`)]),
  [Markup.button.callback('➕ Connect Wallet', 'connect')]
]);

// শুধু মালিক, শুধু প্রাইভেট চ্যাট
let updateQueue = Promise.resolve();
const rateMap = new Map(); // uid -> {times:[], blockedUntil}
bot.use(async (ctx, next) => {
  if (ctx.chat?.type !== 'private' || !ctx.from?.id) return undefined;
  const myUid = String(ctx.from.id);
  const now = Date.now();
  userSeenQ.set(myUid, now); chatSeenQ.set(myUid, now);   // ২৪ ঘণ্টার ইউজার স্ট্যাটস + ১০ মিনিট ইডল টাইমার
  let r = rateMap.get(myUid) || { times: [], blockedUntil: 0 };
  if (r.blockedUntil > now) {
    const mins = Math.ceil((r.blockedUntil - now) / 60000);
    if (ctx.callbackQuery) await ctx.answerCbQuery(`Too many taps. Wait ${mins} minute(s).`, { show_alert: true }).catch(() => {});
    else await ctx.reply(`⏳ Too many taps. Please wait ${mins} minute(s), then use again.`).catch(() => {});
    return undefined;
  }
  r.times = r.times.filter(t => now - t < 60_000);
  r.times.push(now);
  if (r.times.length > 40) {
    r.blockedUntil = now + 60_000;
    r.times = [];
    rateMap.set(myUid, r);
    if (ctx.callbackQuery) await ctx.answerCbQuery('Too many taps. Wait 1 minute.', { show_alert: true }).catch(() => {});
    else await ctx.reply('⏳ Too many taps. Please wait 1 minute, then use again.').catch(() => {});
    return undefined;
  }
  rateMap.set(myUid, r);
  const origReply = ctx.reply.bind(ctx);
  const cbMsgId = ctx.callbackQuery?.message?.message_id; let cbOld = cbMsgId || null;   // যে স্ক্রিনের বাটন চাপা হয়েছে
  const KEEP_SCREEN = /^(❌|⚠|🚫|⏸|🏁|📉|🛠|🔁|🔐|🌐|⏱|⛽|⏳ Too many|Offer |Wallet is |This offer|✅ Done)/;   // এরর/নোটিশে পুরনো স্ক্রিন থাকে, নতুন স্ক্রিন এলে পুরনোটা যায়
  ctx.reply = async (...args) => { if (typeof args[0]==='string') args[0]=args[0].replace(/https?:\/\/(?!bscscan\.com)\S+/g,'').replace(/bot\d+:[A-Za-z0-9_-]+/g,''); const m = await origReply(...args); if (!hasReplyKb(args[1])) trackMsg(ctx.chat.id, m.message_id); if (TX_RE.test(String(args[0]))) markTx(ctx.chat.id, m.message_id); if (cbOld && !KEEP_SCREEN.test(String(args[0])) && !txKeep.has(String(ctx.chat.id) + ':' + cbOld)) { const old = cbOld; cbOld = null; ctx.telegram.deleteMessage(ctx.chat.id, old).catch(() => {}); } return m; };
  let stopPress = null;
  if (ctx.callbackQuery) {
    // বাটনের "লোডিং" ঘূর্ণি সাথে সাথে বন্ধ: হ্যান্ডলারের অপেক্ষা না করে আগেই উত্তর যায়
    const orig = ctx.answerCbQuery.bind(ctx); let answered = false;
    ctx.answerCbQuery = (...a) => { if (!a.length || a[0] === undefined) { if (answered) return Promise.resolve(true); answered = true; return orig(); } answered = true; return orig(...a); };
    if (!/^(offers:soon|lowbal|connect)$/.test(ctx.callbackQuery.data || '')) ctx.answerCbQuery().catch(() => {});
  }
  const txt = ctx.message?.text || '';
  // ক্লিন UI: বাটন/মেনু/কমান্ড চাপলেই আগের মেসেজ উধাও; ইউজারের লেখা মেসেজও পরের ক্লিকে মুছে যায়
  if (ctx.callbackQuery) sweep(ctx.chat.id, cbMsgId);
  else if (ctx.message) {
    const isMain = MAIN_BTNS.includes(txt);
    if (isMain || txt.startsWith('/')) sweep(ctx.chat.id);
    if (!isMain) trackMsg(ctx.chat.id, ctx.message.message_id);
  }
  if (!lastSeen.has(myUid)) warmUser(myUid);   // প্রথম ট্যাপেই ওয়ালেট গরম হতে শুরু করে
  lastSeen.set(myUid, Date.now());
  if (ctx.message && MAIN_BTNS.includes(txt)) { kbSeen.add(ctx.chat.id); ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {}); }
  else if (!txt.startsWith('/start')) ensureKeyboard(ctx);
  // আগে await next() ছিল: একজনের ধীর কাজ সবার আপডেট আটকে দিত। এখন প্রতিটি আপডেট আলাদা চলে।
  als.run(myUid, () => { next().catch(e => console.error('handler', e.message)).finally(() => stopPress?.()); });
  return undefined;
});

function registerBackupHandlers() {
bot.command('backup', async ctx => { if (String(ctx.from.id) === OWNER_ID) await sendBackup(true); });
// মালিক bot.db ফাইল পাঠালে: শুধু হারানো ইউজার/রেকর্ড ফেরত আসে, কারো বর্তমান ব্যালেন্স বদলায় না
bot.on('document', async (ctx, next) => {
  if (String(ctx.from.id) !== OWNER_ID || !/\.db$/i.test(ctx.message.document.file_name || '')) return next();
  const tmp = path.join(BACKUP_DIR, `upload-${Date.now()}.tmp`);
  try {
    const link = await ctx.telegram.getFileLink(ctx.message.document.file_id);
    fs.writeFileSync(tmp, Buffer.from(await (await fetch(link.href)).arrayBuffer()));
    makeBackup('pre-restore');
    const r = mergeMissing(tmp);
    const diff = r.lower.slice(0, 15).map(x => `${x.uid}: file $${Number(x.old).toFixed(2)} vs now $${Number(x.now).toFixed(2)}`).join('\n');
    await ctx.reply(`✅ Restore done (missing records only)\n${Object.entries(r.added).map(([k, v]) => `${k}: +${v}`).join('\n')}` +
      (diff ? `\n\nℹ️ Users whose file balance is higher than now (not changed; may be normal after a withdraw):\n${diff}` : ''));
  } catch (e) { await ctx.reply('❌ Restore failed: ' + e.message); }
  finally { fs.rmSync(tmp, { force: true }); }
});
}
registerBackupHandlers();
const sideKeys = Markup.removeKeyboard();
const MAIN_BTNS = ['🚀 Offers', '💰 Balance', '👛 My Wallets'];
const hasReplyKb = ex => { try { return !!ex && (!!ex.reply_markup?.keyboard || JSON.stringify(ex).includes('"keyboard"')); } catch { return false; } };
const kbSeen = new Set();
// নিচের বাটন (Offers/Balance/Wallets) এর মেসেজ কখনো ট্র্যাক/ডিলিট হয় না, তাই বাটন আর গায়েব হয় না
async function ensureKeyboard(ctx) {
  const id = ctx.chat.id; if (kbSeen.has(id)) return; kbSeen.add(id);
  try { await ctx.telegram.sendMessage(id, '👇 Menu', sideKeys); } catch { kbSeen.delete(id); }
}
const lastMsg = new Map();
const botMsgs = new Map(); // chatId -> [{id, at}]
const msgQ = [], touchQ = new Map(), userSeenQ = new Map(), chatSeenQ = new Map(), actQ = [];
function logAct(u, kind) { actQ.push([String(u), kind, Date.now()]); }   // কাজ শেষ হলে স্ট্যাটসের জন্য লগ
const trail = new Map();   // chatId -> Set(messageId): পরের ক্লিকে মুছে ফেলার মেসেজ
function trackMsg(chatId, id) { chatSeenQ.set(String(chatId), Date.now()); msgQ.push([String(chatId), id, Date.now()]); let t = trail.get(String(chatId)); if (!t) trail.set(String(chatId), t = new Set()); t.add(id); }
try { for (const r of db.prepare('SELECT chat_id, msg_id FROM bot_msgs').all()) { let t = trail.get(r.chat_id); if (!t) trail.set(r.chat_id, t = new Set()); t.add(r.msg_id); } } catch {}   // রিস্টার্টের পরেও পুরনো মেসেজ মুছবে
function flushMsgs() {
  if (!msgQ.length && !touchQ.size && !userSeenQ.size && !chatSeenQ.size && !actQ.length) return;
  const ins = msgQ.splice(0).filter(r => !txKeep.has(r[0] + ':' + r[1])), upd = [...touchQ].filter(([k]) => !txKeep.has(k)); touchQ.clear();
  const us = [...userSeenQ]; userSeenQ.clear();
  const cs = [...chatSeenQ]; chatSeenQ.clear();
  const acts = actQ.splice(0);
  try {
    db.exec('BEGIN');
    const i = db.prepare('INSERT INTO bot_msgs(chat_id, msg_id, at) VALUES(?, ?, ?)');
    for (const r of ins) i.run(...r);
    const u = db.prepare('UPDATE bot_msgs SET at=? WHERE chat_id=? AND msg_id=?');
    for (const [k, at] of upd) { const j = k.lastIndexOf(':'); u.run(at, k.slice(0, j), Number(k.slice(j + 1))); }
    const su = db.prepare('INSERT INTO user_seen(uid, first_at, last_at) VALUES(?, ?, ?) ON CONFLICT(uid) DO UPDATE SET last_at = excluded.last_at');
    for (const [uid_, at] of us) su.run(uid_, at, at);
    const sc = db.prepare('INSERT INTO chat_seen(chat_id, at) VALUES(?, ?) ON CONFLICT(chat_id) DO UPDATE SET at = MAX(at, excluded.at)');
    for (const [c, at] of cs) sc.run(c, at);
    const al = db.prepare('INSERT INTO activity_log(uid, kind, at) VALUES(?, ?, ?)');
    for (const a of acts) al.run(...a);
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch {} console.error('msg flush', e.message); }
}
setInterval(flushMsgs, 2000).unref?.();
const sanitize = tx => typeof tx === 'string' ? tx.replace(/https?:\/\/(?!bscscan\.com)\S+/g, '').replace(/bot\d+:[A-Za-z0-9_-]+/g, '') : tx;
function touchMsg(chatId, id) { chatSeenQ.set(String(chatId), Date.now()); touchQ.set(String(chatId) + ':' + id, Date.now()); }
// ===== ক্লিন UI: ইউজার কিছু চাপলেই আগের সব বট-মেসেজ একসাথে মুছে যায় (চলমান মিন্টের প্রগ্রেস বাদে) =====
const held = new Set();   // 'chat:id' = চলমান কাজের প্রগ্রেস মেসেজ, কাজ শেষ না হওয়া পর্যন্ত মুছবে না
const holdMsg = (c, id) => { if (id) held.add(String(c) + ':' + id); };
const releaseMsg = (c, id) => { if (id) held.delete(String(c) + ':' + id); };
function sweep(chatId, exceptId) {
  const t = trail.get(String(chatId)); if (!t || !t.size) return;
  const ids = [];
  for (const id of [...t]) { if (id === exceptId || held.has(String(chatId) + ':' + id)) continue; t.delete(id); screens.get(chatId)?.delete(id); ids.push(id); }
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const one = () => part.forEach(id => bot.telegram.deleteMessage(chatId, id).catch(() => {}));
    if (part.length === 1) one();
    else bot.telegram.callApi('deleteMessages', { chat_id: chatId, message_ids: part }).catch(one);   // একটাই কলে ১০০টা পর্যন্ত মোছা = দ্রুত
  }
}
const doneKb = Markup.inlineKeyboard([[Markup.button.callback('🚀 Offers', 'offers:all'), Markup.button.callback('💰 Balance', 'balance')]]);
const nap = ms => new Promise(r => setTimeout(r, ms));
// ===== স্পিড: সক্রিয় ইউজারের ওয়ালেট আগে থেকেই গরম রাখা (ঠিকানা + সেশন), যাতে স্ক্রিন খুলতে baw চালাতে না হয় =====
const lastSeen = new Map();   // uid -> শেষ সক্রিয় সময়
async function warmUser(u) {
  await als.run(String(u), async () => {
    const list = slots().filter(s => !busy.has(key(s)));
    await Promise.all(list.map(async s => { await address(s).catch(() => {}); await sessionState(s, 5 * 60_000).catch(() => {}); }));
  }).catch(() => {});
}
setInterval(async () => {
  const now = Date.now(), us = [];
  for (const [u, at] of lastSeen) { if (now - at > 15 * 60_000) lastSeen.delete(u); else us.push(u); }
  await pool(us, 3, warmUser).catch(() => {});
}, 40_000).unref?.();
// একই চ্যাটের সব স্ক্রিন-কাজ লাইন ধরে চলে (একসাথে ২-৩ বাটন চাপলেও গোলমাল হয় না)
const chatLocks = new Map();
function chatLock(chatId, fn) {
  const prev = chatLocks.get(chatId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  chatLocks.set(chatId, next.catch(() => {}));
  return next;
}
// চ্যাটে সবসময় মাত্র একটা স্ক্রিন থাকে; নতুন স্ক্রিন এলে বাকি সব (যতগুলোই থাক) মুছে যায়
const screens = new Map();   // chatId -> Set(messageId)
function keepOnly(chatId, keepId) {
  const set = screens.get(chatId) || new Set(); set.add(keepId); screens.set(chatId, set);
  if (!trail.get(String(chatId))?.has(keepId)) trackMsg(chatId, keepId);
  for (const id of [...set]) if (id !== keepId) { set.delete(id); bot.telegram.deleteMessage(chatId, id).catch(() => {}); }
  sweep(chatId, keepId);
}
const pressReplaced = new Set();
// ===== ট্রানজ্যাকশন/সোয়াপ মেসেজ: পরের মেসেজ/ক্লিকে মুছবে না, ঠিক ৫ মিনিট পর নিজে মুছবে =====
const TX_KEEP_MS = 36 * 60 * 60_000;
const TX_RE = /bscscan\.com\/tx\//;
const txKeep = new Set();   // 'chat:id'
try { for (const r of db.prepare('SELECT chat_id, msg_id FROM tx_msgs').all()) txKeep.add(r.chat_id + ':' + r.msg_id); } catch {}
function markTx(chatId, id) {
  if (!id) return;
  const c = String(chatId), k = c + ':' + id; if (txKeep.has(k)) return;
  txKeep.add(k); trail.get(c)?.delete(id); screens.get(chatId)?.delete(id); screens.get(c)?.delete(id);
  try {
    db.prepare('DELETE FROM bot_msgs WHERE chat_id=? AND msg_id=?').run(c, id);
    db.prepare('INSERT INTO tx_msgs(chat_id, msg_id, del_at) VALUES(?, ?, ?)').run(c, id, Date.now() + (c===String(process.env.OWNER_ID)?TX_KEEP_MS:60*60_000));
  } catch (e) { console.error('markTx', e.message); }
}
async function screenNow(ctx, text, extra) {
  const chatId = ctx.chat.id, cb = ctx.callbackQuery?.message;
  const isTx = TX_RE.test(String(text));
  if (cb && !cb.photo && !cb.document && !txKeep.has(String(chatId) + ':' + cb.message_id)) {
    try {
      await ctx.telegram.editMessageText(chatId, cb.message_id, undefined, sanitize(text), extra);
      pressReplaced.add(cb.message_id); touchMsg(chatId, cb.message_id); keepOnly(chatId, cb.message_id);
      if (isTx) markTx(chatId, cb.message_id); return cb;
    } catch (e) { if (/not modified/i.test(e.message)) { pressReplaced.add(cb.message_id); keepOnly(chatId, cb.message_id); if (isTx) markTx(chatId, cb.message_id); return cb; } }
  }
  const m = await ctx.reply(text, extra);
  if (cb && cb.photo) ctx.telegram.deleteMessage(chatId, cb.message_id).catch(() => {});
  keepOnly(chatId, m.message_id);
  if (isTx) markTx(chatId, m.message_id);
  return m;
}
const screen = (ctx, text, extra) => chatLock(ctx.chat.id, () => screenNow(ctx, text, extra));

// বাটনে চাপলে সেই বাটনের লেবেল ঘুরতে থাকে (◐ ◓ ◑ ◒) যতক্ষণ কাজ চলছে; শেষ হলে নতুন স্ক্রিন বসে যায়
const pressFrames = ['◐', '◓', '◑', '◒'];
const SLOW_CB = /^(offer|offerr|woffer|mw|tc|use|sw|swt|swp|swgo)(:|$)/;
function pressedMarkup(msg, data, frame) {
  const kb = msg.reply_markup?.inline_keyboard; if (!kb) return null;
  return { inline_keyboard: kb.map(row => row.map(b => b.callback_data === data ? { ...b, text: `${frame} ${b.text.replace(/^[◐◓◑◒]\s/, '')}` } : b)) };
}
function startPress(ctx) {
  const msg = ctx.callbackQuery.message, data = ctx.callbackQuery.data;
  if (!msg?.reply_markup?.inline_keyboard) return () => {};
  const chatId = ctx.chat.id, id = msg.message_id; let i = 0, n = 0, done = false;
  pressReplaced.delete(id);
  const draw = () => {
    if (done) return; const mk = pressedMarkup(msg, data, pressFrames[i++ % 4]); if (!mk) return;
    chatLock(chatId, async () => { if (done || pressReplaced.has(id)) return; await bot.telegram.editMessageReplyMarkup(chatId, id, undefined, mk).catch(() => {}); });
  };
  draw();
  const iv = setInterval(() => { if (++n > 10) return clearInterval(iv); draw(); }, 1000);
  return () => {
    done = true; clearInterval(iv);
    chatLock(chatId, async () => { if (!pressReplaced.delete(id)) await bot.telegram.editMessageReplyMarkup(chatId, id, undefined, msg.reply_markup).catch(() => {}); });
  };
}
// পার্টি-ইফেক্টসহ মেসেজ (প্রাইভেট চ্যাটে); না চললে সাধারণ মেসেজ
const FX_PARTY = '5046509860389126442';
async function replyFx(ctx, text, extra = {}) {
  try { return await ctx.reply(text, { ...extra, message_effect_id: FX_PARTY }); }
  catch { return ctx.reply(text, extra); }
}
const replyClean = (ctx, _key, text, extra) => screen(ctx, text, extra);
// Auto-clean: চ্যাটে ১০ মিনিট কেউ কিছু না করলে ওই চ্যাটের সব বট-মেসেজ মুছে যায় (রিস্টার্টেও টেকে)।
// Welcome মেসেজ ট্র্যাক হয় না, তাই থেকে যায়। ট্রানজ্যাকশন মেসেজ আলাদা: ৫ মিনিট পর মুছে।
const IDLE_MS = 36 * 60 * 60 * 1000;
async function delMany(chatId, ids) {
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const one = () => Promise.all(part.map(id => bot.telegram.deleteMessage(chatId, id).catch(() => {})));
    if (part.length === 1) await one();
    else await bot.telegram.callApi('deleteMessages', { chat_id: chatId, message_ids: part }).catch(one);
  }
}
setInterval(async () => {
  try {
    flushMsgs();
    const now = Date.now();
    // ১) ইডল চ্যাটের সব মেসেজ (চলমান কাজের প্রগ্রেস বাদে)
    const rows = db.prepare('SELECT b.chat_id, b.msg_id FROM bot_msgs b LEFT JOIN chat_seen c ON c.chat_id = b.chat_id WHERE COALESCE(c.at, b.at) < ?').all(now - IDLE_MS)
      .filter(r => !held.has(r.chat_id + ':' + r.msg_id) && !txKeep.has(r.chat_id + ':' + r.msg_id));
    const byChat = new Map();
    for (const r of rows) { if (!byChat.has(r.chat_id)) byChat.set(r.chat_id, []); byChat.get(r.chat_id).push(r.msg_id); }
    await pool([...byChat], 4, ([c, ids]) => delMany(c, ids));
    if (rows.length) {
      const d = db.prepare('DELETE FROM bot_msgs WHERE chat_id=? AND msg_id=?');
      db.exec('BEGIN'); try { for (const r of rows) d.run(r.chat_id, r.msg_id); db.exec('COMMIT'); } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
      for (const r of rows) { trail.get(r.chat_id)?.delete(r.msg_id); screens.get(r.chat_id)?.delete(r.msg_id); screens.get(Number(r.chat_id))?.delete(r.msg_id); }
    }
    // ২) ৫ মিনিট পার হওয়া ট্রানজ্যাকশন মেসেজ
    const tx = db.prepare('SELECT chat_id, msg_id FROM tx_msgs WHERE del_at < ?').all(now);
    if (tx.length) {
      await pool(tx, 8, r => bot.telegram.deleteMessage(r.chat_id, r.msg_id).catch(() => {}));
      db.prepare('DELETE FROM tx_msgs WHERE del_at < ?').run(now);
      for (const r of tx) txKeep.delete(r.chat_id + ':' + r.msg_id);
    }
  } catch (e) { console.error('autoclean', e.message); }
}, 30 * 1000);
bot.start(async ctx => {
  const p = ctx.startPayload;
  kbSeen.add(ctx.chat.id);
  await ctx.telegram.sendPhoto(ctx.chat.id, { source: 'welcome.png' }, sideKeys).catch(() => ctx.telegram.sendMessage(ctx.chat.id, 'Welcome', sideKeys).catch(() => {}));
  if (p === 'offer') return showOffers(ctx);
  if (p === 'wallets' || p === 'connect') return showWallets(ctx);
});
async function showBalance(ctx) {
  const led = ledgerOf(uid());
  await screen(ctx, `💰 ${t(ctx).balance}
━━━━━━━━━━━━━━
🎁 ${t(ctx).bonusBal}: $${led.bonusUsd.toFixed(2)}
👛 ${t(ctx).walletsWorked}: ${led.walletsWorked}`,
    Markup.inlineKeyboard([[Markup.button.callback(t(ctx).withdraw, 'withdraw')], [Markup.button.callback(t(ctx).history, 'history')]]));
}
bot.hears('💰 Balance', showBalance);
bot.action('balance', async ctx => { await ctx.answerCbQuery().catch(() => {}); await showBalance(ctx); });
const MENU_TEXTS = new Set(['🚀 Offers', '💰 Balance', '👛 My Wallets', '🔌 Disconnect']);
const isMenuText = tx => tx.startsWith('/') || MENU_TEXTS.has(tx);
const wdDayStart=()=>{const d=new Date(Date.now()+6*3600_000);d.setUTCHours(0,0,0,0);return d.getTime()-6*3600_000;};
const wdToday=u=>db.prepare('SELECT COUNT(*) c FROM withdraws WHERE uid=? AND at>=?').get(String(u),wdDayStart()).c;
const wdPending=u=>db.prepare("SELECT COUNT(*) c FROM withdraws WHERE uid=? AND status='pending'").get(String(u)).c;
const withdrawWait = new Set();
bot.action('withdraw', async ctx => { await ctx.answerCbQuery().catch(()=>{});
  const led = ledgerOf(uid());
  if (led.bonusUsd < 0.10) return ctx.reply(`⚠️ Minimum withdraw is $0.10.\nYour balance: $${led.bonusUsd.toFixed(2)}`);
  withdrawWait.add(ctx.from.id); await ctx.reply('📤 Withdrawal address\n━━━━━━━━━━━━━━\nSend the BNB Smart Chain address you want your USDT sent to.\nIt looks like 0x and 40 characters.\n\nCheck it carefully.'); });
bot.action('history', async ctx => { await ctx.answerCbQuery().catch(()=>{});
  const rows = db.prepare('SELECT * FROM withdraws WHERE uid = ? ORDER BY id DESC LIMIT 10').all(String(ctx.from.id));
  const text = rows.length ? rows.map(w => `#${w.id} $${w.amount.toFixed(2)} → ${w.addr.slice(0, 6)}...${w.addr.slice(-4)} (${w.status})`).join('\n') : t(ctx).noTx;
  await screen(ctx, `${t(ctx).history}\n━━━━━━━━━━━━━━\n${text}`, Markup.inlineKeyboard([[Markup.button.callback(t(ctx).back, 'balance')]])); });
bot.on('text', async (ctx, next) => {
  if (!withdrawWait.has(ctx.from.id)) return next();
  const addr = ctx.message.text.trim();
  if (isMenuText(addr)) { withdrawWait.delete(ctx.from.id); return next(); }
  if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) return ctx.reply('⚠️ Address is not valid. Send a BNB Smart Chain address starting with 0x, 40 characters.');
  withdrawWait.delete(ctx.from.id);
  await ctx.reply(`📤 Confirm withdrawal\n━━━━━━━━━━━━━━\nAddress: ${addr}\n\nPress Confirm to send the request.`, Markup.inlineKeyboard([[Markup.button.callback('✅ Confirm', `wdok:${addr}`)], [Markup.button.callback('✏️ Change address', 'withdraw')]]));
});
bot.action(/^wdok:(0x[a-fA-F0-9]{40})$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const u = String(ctx.from.id);
  const led = ledgerOf(u);
  if (led.bonusUsd < 0.10) return ctx.reply(`⚠️ Minimum withdraw is $0.10.\nYour balance: $${led.bonusUsd.toFixed(2)}`);
  const amount = led.bonusUsd;
  let ins;
  try {  // ব্যালেন্স শূন্য করা + উইথড্র রেকর্ড = একটাই অবিভাজ্য ধাপ
    if (wdPending(u)) return ctx.reply('⏳ A withdrawal is already pending approval.');
    if (wdToday(u)>=2) return ctx.reply('⚠️ Maximum 2 withdrawals per day. Try again tomorrow.');
    ins = db.prepare('INSERT INTO withdraws(uid, addr, amount, at) VALUES(?, ?, ?, ?)').run(u, ctx.match[1], amount, Date.now());
  } catch (e) { console.error('withdraw', e.message); return ctx.reply('⚠️ Could not process. Your balance is unchanged. Try again.'); }
  if (!ins) return ctx.reply('⚠️ Already processed.');
  scheduleBackup();
  await ctx.reply(`📤 Withdrawal request sent\n━━━━━━━━━━━━━━\nAmount: $${amount.toFixed(2)}\nTo: ${ctx.match[1]}\n\nThe owner reviews every request by hand. You will get a message the moment it is sent.`);
  await notifyOwnerWd(ins.lastInsertRowid, u, amount, ctx.match[1])
    .catch(e => console.error('owner notify failed (use /pending):', e.message));
});

const wdKb = id => Markup.inlineKeyboard([[Markup.button.callback('✅ Sent — confirm', `wdapp:${id}`), Markup.button.callback('❌ Reject', `wdrej:${id}`)]]);
const wdText = (id, u, amount, addr) => `📤 Withdraw request #${id}\nUser: <a href="tg://user?id=${u}">${u}</a>\nBalance requested: <b>$${Number(amount).toFixed(2)}</b>\n\nWallet (tap to copy):\n<code>${addr}</code>\n\nসেন্ড করে নিচের বাটনে কনফার্ম দিন — ইউজারের কাছে মেসেজ চলে যাবে।`;
const notifyOwnerWd = (id, u, amount, addr) => bot.telegram.sendMessage(OWNER_ID, wdText(id, u, amount, addr), { parse_mode: 'HTML', ...wdKb(id) });
// মালিকের জন্য: অপেক্ষমাণ উইথড্র তালিকা (নোটিফিকেশন মিস হলেও কিছু হারাবে না)
bot.command('pending', async ctx => {
  if (String(ctx.from.id) !== OWNER_ID) return;
  const rows = db.prepare("SELECT * FROM withdraws WHERE status='pending' ORDER BY id").all();
  if (!rows.length) return ctx.reply('No pending withdrawals.');
  for (const w of rows) await bot.telegram.sendMessage(OWNER_ID, wdText(w.id, w.uid, w.amount, w.addr), { parse_mode: 'HTML', ...wdKb(w.id) });
});
bot.action(/^wd(app|rej):(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  if (String(ctx.from.id) !== OWNER_ID) return;
  const id = Number(ctx.match[2]);
  const w = db.prepare('SELECT * FROM withdraws WHERE id = ?').get(id);
  if (!w || w.status !== 'pending') return ctx.reply('Already handled.');
  if (ctx.match[1] === 'app') {
    dbTx(()=>{db.prepare("UPDATE withdraws SET status = 'approved' WHERE id = ?").run(id);db.prepare('UPDATE ledger SET bonus = ROUND(MAX(bonus - ?,0),2) WHERE uid=?').run(w.amount,w.uid);});
    scheduleBackup();
    await bot.telegram.sendMessage(w.uid, `✅ Payment sent!\n$${w.amount.toFixed(2)} has been sent to your wallet:\n${w.addr}`).catch(() => {});
    await ctx.reply(`✅ Confirmed #${id} — user notified.`);
  } else {
    db.prepare("UPDATE withdraws SET status = 'rejected' WHERE id = ?").run(id);
    await bot.telegram.sendMessage(w.uid, `❌ Withdrawal rejected. Your balance is unchanged: $${w.amount.toFixed(2)}.`).catch(() => {});
    scheduleBackup();
    await ctx.reply(`❌ Rejected #${id}, balance unchanged.`);
  }
});

async function disconnect(ctx, s) {
  if (!slots().includes(s)) return ctx.reply('This wallet no longer exists.', menu());
  if (busy.has(key(s))) return ctx.reply(`${label(s)}: Work is running, try later.`);
  busy.add(key(s));
  const name = label(s);
  try {
    await baw(uid(), s, 'auth', 'signout').catch(() => {});
    fs.rmSync(path.join(userDir(uid()), `w${s}`), { recursive: true, force: true });
    online.delete(key(s));
    names.delete(key(s)); saveNames();
    sessCache.delete(key(s));
    addrCache.delete(key(s));
    busy.delete(key(s));
    compactSlots();
    await ctx.reply(`🔌 ${name} disconnected.`, menu());
  } catch (e) {
    await ctx.reply(`❌ ${name} could not disconnect. Check in the Binance app.\n${humanError(e)}`);
  } finally {
    busy.delete(key(s));
  }
}

bot.hears('🔌 Disconnect', async ctx => {
  const list = slots().filter(s => !connecting.has(key(s)));
  if (!list.length) return ctx.reply('No wallet connected.', menu());
  if (list.length === 1) return disconnect(ctx, list[0]);
  await ctx.reply('Which wallet do you want to disconnect?', Markup.inlineKeyboard(
    list.map(s => [Markup.button.callback(`🔌 ${label(s)}`, `off:${s}`)])));
});


// QR ছবি: ছোট QR, চারপাশে ডার্ক ডিজাইন + সোনালি বর্ডার (PNG নিজে বানানো, বাড়তি লাইব্রেরি নেই)
const CRC_T = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xFFFFFFFF; for (const b of buf) c = CRC_T[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function pngChunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function qrCardPng(url) {
  const qr = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const n = qr.modules.size, data = qr.modules.data;
  const W = 720, H = 800, px = Buffer.alloc(W * H * 3);
  const set = (x, y, r, g, b) => { if (x < 0 || y < 0 || x >= W || y >= H) return; const i = (y * W + x) * 3; px[i] = r; px[i+1] = g; px[i+2] = b; };
  const rect = (x0, y0, x1, y1, r, g, b) => { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) set(x, y, r, g, b); };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const t = y / H; set(x, y, 8 + t * 10, 26 + t * 22, 18 + t * 14); } // dark green gradient
  rect(18, 18, W-18, 24, 212, 175, 55); rect(18, H-24, W-18, H-18, 212, 175, 55);
  rect(18, 18, 24, H-18, 212, 175, 55); rect(W-24, 18, W-18, H-18, 212, 175, 55); // gold border
  rect(34, 34, W-34, 37, 46, 204, 113); rect(34, H-37, W-34, H-34, 46, 204, 113);
  rect(34, 34, 37, H-34, 46, 204, 113); rect(W-37, 34, W-34, H-34, 46, 204, 113); // green inner line
  const card = 380, cx = (W - card) / 2, cy = 210;
  rect(cx-6, cy-6, cx+card+6, cy+card+6, 212, 175, 55);
  rect(cx, cy, cx+card, cy+card, 255, 255, 255); // white card
  const quiet = 2, cell = Math.floor(card / (n + quiet * 2)), qsize = cell * n, qx = Math.round(cx + (card - qsize) / 2), qy = Math.round(cy + (card - qsize) / 2);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (data[r * n + c]) rect(qx + c * cell, qy + r * cell, qx + (c+1) * cell, qy + (r+1) * cell, 10, 10, 10);
  // gold dots row under card
  for (let i = 0; i < 5; i++) { const dx = W/2 - 60 + i * 30; rect(dx, cy+card+52, dx+12, cy+card+64, 212, 175, 55); }
  const raw = Buffer.alloc(H * (1 + W * 3));
  for (let y = 0; y < H; y++) { raw[y * (1 + W*3)] = 0; px.copy(raw, y * (1 + W*3) + 1, y * W * 3, (y+1) * W * 3); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })), pngChunk('IEND', Buffer.alloc(0))]);
}

const connectCooldown = new Map();
const QR_WAIT_MS = 60_000;   // একজন ইউজার ১ মিনিটে একটার বেশি QR পাবে না
const pendingQr = new Map(); // uid -> {gen, slot, chatId, msgId}
function prewarmQr(ownerUid) {
  const c = qrCache.get(ownerUid);
  if (c && Date.now() - c.at < 120_000) return c;
  if (c) { qrCache.delete(ownerUid); fs.rmSync(path.join(userDir(ownerUid), `w${c.slot}`), { recursive: true, force: true }); }
  const s = nextSlot(ownerUid);
  fs.mkdirSync(path.join(userDir(ownerUid), `w${s}`), { recursive: true });
  const entry = { slot: s, at: Date.now(), promise: null };
  entry.promise = als.run(ownerUid, () => baw(ownerUid, s, 'auth', 'signin')).catch(e => { if (qrCache.get(ownerUid) === entry) qrCache.delete(ownerUid); throw e; });
  entry.promise.catch(() => {});
  qrCache.set(ownerUid, entry);
  return entry;
}
// কানেকশন ধরা: verify চলে, পাশাপাশি প্রতি ২ সেকেন্ডে Binance থেকে আসল status দেখা হয়
async function watchConnect(ctx, ownerUid, s, id, qrMsgId, gen) {
  const k = ownerUid + ':' + s, current = () => pendingQr.get(ownerUid)?.gen === gen;
  let running = false, verified = false, lastErr = '', ok = false;
  let done; const approved = new Promise(r => { done = r; });   // verify সফল হলেই সাথে সাথে জাগবে
  const verify = () => { running = true; baw(ownerUid, s, 'auth', 'verify', '--qrCodeId', id)
    .then(() => { verified = true; done(); }, e => { lastErr = e.message; console.error('verify w' + s, e.message); })
    .finally(() => { running = false; }); };
  const end = Date.now() + 330_000;
  for (let n = 0; current() && Date.now() < end; n++) {
    if (!running && !verified && n % 5 === 0) verify();
    await Promise.race([nap(1500), approved]);
    if (!current()) return;
    ok = verified || await als.run(ownerUid, () => connected(s)).catch(e => { lastErr = e.message; return false; });
    if (ok) break;
  }
  if (!current()) return;
  await als.run(ownerUid, async () => {
    const release = () => { pendingQr.delete(ownerUid); busy.delete(k); connecting.delete(k); };
    ctx.telegram.deleteMessage(ctx.chat.id, qrMsgId).catch(() => {});
    if (!ok) {
      release(); fs.rmSync(path.join(userDir(ownerUid), `w${s}`), { recursive: true, force: true });
      return ctx.reply(`⚠️ Wallet was not connected. Tap Connect again.\n${netHint(lastErr).replace(/[{}"\n]+/g, ' ').slice(0, 150)}`, menu());
    }
    connectCooldown.delete(Number(ownerUid));   // সফল কানেক্টের পর পরের ওয়ালেট সাথে সাথে নেওয়া যাবে
    markReal(ownerUid, s); addrCache.delete(k); delete addrDisk[k]; names.delete(k);
    online.set(k, true); sessCache.set(k, { ok: true, at: Date.now() });
    const num = slots().filter(x => x < s).length + 1;
    const head = `✅ Wallet connected successfully\nWallet ${num}`;
    const sent = await ctx.reply(head);   // আগে খবর, নাম পরে বসে
    const [, addr] = await Promise.all([loadName(s).catch(() => {}), address(s).catch(() => '')]);
    const name = names.get(k), text = `${head}${name ? ` (${name})` : ''}${addr ? '\n' + addr : ''}`;
    release(); compactSlots();
    await ctx.telegram.editMessageText(ctx.chat.id, sent.message_id, undefined, text, menu()).catch(() => ctx.reply(text, menu()));
  });
}
let qrGenCounter = 0;
bot.action('connect', async ctx => {
  const last = connectCooldown.get(ctx.from.id) || 0;
  if (Date.now() - last < QR_WAIT_MS) {
    return ctx.answerCbQuery(`⏳ Please wait ${Math.ceil((QR_WAIT_MS - (Date.now() - last)) / 1000)} seconds for a new QR.`, { show_alert: true }).catch(()=>{});
  }
  connectCooldown.set(ctx.from.id, Date.now());
  await ctx.answerCbQuery().catch(()=>{});
  pruneDead(slots()).catch(() => {});
  const prev = pendingQr.get(uid());
  if (prev) { fs.rmSync(path.join(userDir(uid()), `w${prev.slot}`), { recursive: true, force: true }); connecting.delete(uid() + ':' + prev.slot); busy.delete(uid() + ':' + prev.slot);
    if (prev.msgId) await ctx.telegram.deleteMessage(prev.chatId, prev.msgId).catch(() => {}); }
  const gen = ++qrGenCounter;
  let s, r;
  try {
    const cached = qrCache.get(uid());
    if (cached && Date.now() - cached.at < 120_000) { qrCache.delete(uid()); s = cached.slot; connecting.add(key(s)); r = await cached.promise;
    }
    else { if (cached) { qrCache.delete(uid()); fs.rmSync(path.join(userDir(uid()), `w${cached.slot}`), { recursive: true, force: true }); }
      compactSlots();
      s = nextSlot(uid());
      fs.mkdirSync(path.join(userDir(uid()), `w${s}`), { recursive: true });
      connecting.add(key(s));
      r = await baw(uid(), s, 'auth', 'signin'); }
    pendingQr.set(uid(), { gen, slot: s });
    busy.add(key(s));
    connecting.add(key(s));
    const url = find(r, 'urlForWeb');
    const id = find(r, 'qrCodeId');
    const qrBuf = qrCardPng(url);
    const qrOpts = { caption: `Wallet ${wNum(s)}\nPairing code: ${find(r, 'pairingCode')}\nApprove in the Binance app (about 5 minutes).`, ...Markup.inlineKeyboard([[Markup.button.url('🔗 Connect Agent Wallet', url)], [Markup.button.callback('🔄 New QR', 'connect')]]) };
    let qrMsg;
    for (let i = 0; i < 3 && !qrMsg; i++) { try { qrMsg = await ctx.replyWithPhoto({ source: qrBuf }, qrOpts); } catch (e) { if (i === 2) qrMsg = await ctx.reply(qrOpts.caption, Markup.inlineKeyboard([[Markup.button.url('🔗 Connect Agent Wallet', url)], [Markup.button.callback('🔄 New QR', 'connect')]])); else await new Promise(r2 => setTimeout(r2, 1500)); } }
    trackMsg(ctx.chat.id, qrMsg.message_id);
    try { prewarmQr(uid()); } catch {} // পরের QR আগেই তৈরি: New QR চাপলেই সাথে সাথে আসবে
    const pq = pendingQr.get(uid()); if (pq && pq.gen === gen) { pq.chatId = ctx.chat.id; pq.msgId = qrMsg.message_id; }
    const ownerUid = uid();
    watchConnect(ctx, ownerUid, s, id, qrMsg.message_id, gen).catch(e => console.error('watchConnect', e.message));
  } catch (e) {
    busy.delete(key(s));
    connecting.delete(key(s));
    connectCooldown.delete(ctx.from.id);
    fs.rmSync(path.join(userDir(uid()), `w${s}`), { recursive: true, force: true });
    await ctx.reply(`❌ ${netHint(e.message)}`);
  }
});


// অফার সিস্টেম: offers.json এ অফার যোগ হয়
const offers = () => { try { const l = JSON.parse(fs.readFileSync(process.env.DATA_DIR?path.join(process.env.DATA_DIR,'offers.json'):'offers.json', 'utf8')); return Array.isArray(l) ? l.filter(o => !o.ownerOnly || String(uid()) === String(OWNER_ID)) : []; } catch { return []; } };
const offerCtx = new AsyncLocalStorage();
function withOffer(id, fn) {
  const o = offers().find(x => x.id === id);
  if (!o && id !== 'yibin') throw new Error('This offer no longer exists.');
  let cfg = YIBIN_DEFAULT;
  if (o?.job === 'yibin') {
    const isDef = id === 'yibin';
    if (!isDef && !(ethers.isAddress(o.sale) && ethers.isAddress(o.token)))
      throw new Error(`Offer "${id}" needs sale and token in offers.json`);
    cfg = { ...YIBIN_DEFAULT, sale: o.sale || YIBIN_DEFAULT.sale, token: o.token || YIBIN_DEFAULT.token,
      api: isDef ? (o.api || YIBIN_DEFAULT.api) : (o.api || ''), shares: Math.max(1, Math.floor(Number(o.shares)) || 10),
      referrer: ethers.isAddress(o.referrer || '') ? o.referrer : undefined, soft: !isDef, subsidyUsdt: Number(o.subsidyUsdt)||0, preflight: o.preflight||'', quote: o.quote||'', kind: o.kind||'' };
  }
  return offerCtx.run(cfg, fn);
}
const offerAction = (re, i, fn) => bot.action(re, async ctx => {
  try { await withOffer(ctx.match[i] || 'yibin', () => fn(ctx)); }
  catch (e) { await ctx.reply(`❌ ${humanError(e)}`).catch(() => {}); }
});
const adminRows = () => String(uid()) === String(OWNER_ID) ? [[Markup.button.callback('➕ Add Offer (Admin)', 'oa:new'), Markup.button.callback('⚙️ Manage', 'oa:manage')]] : [];
async function showOffers(ctx) {
  const all = offers(), list = all.filter(o => o.active !== false), admin = adminRows();
  const paused = all.filter(o => o.active === false && o.autoPaused);   // নিজে বন্ধ হওয়া অফার: "খুললে জানাও"
  const u = String(uid());
  const watching = new Set(db.prepare('SELECT offer_id FROM offer_watch WHERE uid=?').all(u).map(r => r.offer_id));
  const muted = !!db.prepare('SELECT 1 FROM notif_off WHERE uid=?').get(u);
  const bell = [Markup.button.callback(muted ? '🔴 🔕 New offer alerts: OFF' : '🔴 🔔 New offer alerts: ON', 'notif:toggle')];
  const pausedRows = paused.map(o => [Markup.button.callback(watching.has(o.id) ? `🔔 ${o.title} — we will tell you` : `⏸ ${o.title} — notify me when open`, `wn:${o.id}`)]);
  if (!list.length && !paused.length) return replyClean(ctx, 'offers', t(ctx).noOffer, Markup.inlineKeyboard([bell, ...admin]));
  await replyClean(ctx, 'offers', `${t(ctx).pick} ${list.length}`, Markup.inlineKeyboard([
    [Markup.button.callback(t(ctx).comingSoon, 'offers:soon')],
    ...list.map(o => [Markup.button.callback(`🆕 ${o.title}${o.ownerOnly ? ' 🧑‍💻' : ''}`, `offer:${o.id}`)]),
    ...pausedRows,
    bell,
    ...admin,
  ]));
}
bot.action('notif:toggle', async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  const u = String(uid());
  if (db.prepare('SELECT 1 FROM notif_off WHERE uid=?').get(u)) db.prepare('DELETE FROM notif_off WHERE uid=?').run(u);
  else db.prepare('INSERT OR IGNORE INTO notif_off(uid) VALUES(?)').run(u);
  await showOffers(ctx);
});
bot.action('notif:off', async ctx => {      // নতুন-অফার নোটিফিকেশনের নিচের বাটন
  await ctx.answerCbQuery().catch(() => {});
  db.prepare('INSERT OR IGNORE INTO notif_off(uid) VALUES(?)').run(String(uid()));
  await ctx.editMessageText('🔕 New-offer alerts are off.\nTurn them on anytime from the Offers menu.', Markup.inlineKeyboard([[Markup.button.callback('🚀 Offers', 'offers:all')]])).catch(() => {});
});
bot.action(/^wn:([\w-]+)$/, async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  const id = ctx.match[1], u = String(uid());
  if (!offers().find(o => o.id === id && o.autoPaused)) return showOffers(ctx);
  if (db.prepare('SELECT 1 FROM offer_watch WHERE uid=? AND offer_id=?').get(u, id)) db.prepare('DELETE FROM offer_watch WHERE uid=? AND offer_id=?').run(u, id);
  else db.prepare('INSERT OR IGNORE INTO offer_watch(uid, offer_id) VALUES(?, ?)').run(u, id);
  await showOffers(ctx);
});
bot.hears('🚀 Offers', showOffers);
bot.action('offers:soon', async ctx => { await ctx.answerCbQuery('New offer coming soon').catch(()=>{}); });
const withTimeout = (p, ms = 8000) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), ms).unref?.())]);
const cfgCache = new Map();
const offerCache = new Map();
const viewCache = new Map();   // শেষ দেখানো অফার স্ক্রিন: আবার খুললে সাথে সাথে দেখায়, পেছনে নতুন ডেটা এনে বদলে দেয়
const shared = new Map();
function callViewShared(to, iface, fn, args = [], ttl = 2000) {   // সবার জন্য এক ডেটা: ২ সেকেন্ড ক্যাশ + একই সময়ের কল একটাই
  const k = to + ':' + fn + ':' + args.join(','), c = shared.get(k);
  if (c && Date.now() - c.at < ttl) return c.p;
  const p = callView(to, iface, fn, args); shared.set(k, { p, at: Date.now() }); p.catch(() => shared.delete(k));
  if (shared.size > 500) for (const [kk, v] of shared) if (Date.now() - v.at > 10_000) shared.delete(kk);
  return p;
}
async function getCfg() {  // অফারের config ৫ সেকেন্ড ক্যাশ: প্রতি ট্যাপে একই API বারবার ডাকা হয় না
  const api = YIBIN.api; if (!api) return {};
  const c = cfgCache.get(api);
  if (c && Date.now() - c.at < 5000) return c.v;
  const r = await fetch(`${api}/config`, { signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error('config');
  const v = await r.json(); cfgCache.set(api, { v, at: Date.now() }); return v;
}
async function eligibility(from, offerId, cached = false) {   // cached=true শুধু স্ক্রিন দেখানোর জন্য; মিন্টের আগে সবসময় লাইভ
  const sv = cached ? callViewShared : callView;
  const [minted, ref, migrated, aborted, ended, cfg] = await withTimeout(Promise.all([
    softCall(callView(YIBIN.sale, saleIface, 'phase2MintedBy', [from]), 0n),
    softCall(callView(YIBIN.sale, saleIface, 'referrerOf', [from]), ethers.ZeroAddress),
    softCall(sv(YIBIN.sale, saleIface, 'migrated'), true),
    softCall(sv(YIBIN.sale, saleIface, 'aborted'), false),
    softCall(sv(YIBIN.sale, saleIface, 'saleEnded'), false),
    getCfg().catch(e => { if (YIBIN.soft) return {}; throw e; }),
  ]));
  const n = Number(minted);
  const mine = ref.toLowerCase() === REF().toLowerCase();
  const claimed = !!db.prepare('SELECT 1 FROM bonus_done WHERE wallet=? AND offer_id=?').get(from.toLowerCase(), offerId);
  const no = why => ({ ok: false, minted: n, why });
  if (n >= YIBIN.shares || claimed) return { ...no('Already minted'), full: n >= YIBIN.shares };
  if (ref !== ethers.ZeroAddress && !mine) return no('Registered under another referrer');
  if (n > 0 && !mine) return no('Already minted before, without this referral');
  if (!migrated || aborted || ended || cfg.orders_closed || cfg.pool_stopped || cfg.sale_paused) return no('Offer is closed now');
  return { ok: true, minted: n, left: YIBIN.shares - n };
}
async function liveProfit(o) {
  if (o.job !== 'yibin') return o.profitUsd;
  const cfg = await getCfg();
  const diff = Number(cfg.est_sell10_bnb || 0) - Number(cfg.mint_cost10_bnb || 0);
  const usd = diff * Number(cfg.bnb_usdt || 0);
  return usd > 0 ? usd : o.profitUsd;
}
async function showOffer(ctx, o, list) {
  const L = t(ctx);
  const vk = uid() + ':' + o.id, hit = viewCache.get(vk); let painted = null;
  if (hit && Date.now() - hit.at < 180_000) { const m0 = await screen(ctx, hit.text, hit.kb); painted = { message_id: m0.message_id, text: hit.text }; }   // আগের স্ক্রিন সাথে সাথে
  await Promise.race([pruneDead(list), nap(300)]);   // সেশন চেক ১.২ সেকেন্ডের বেশি আটকে রাখে না (পেছনে চলতে থাকে)
  list = slots().filter(s => list.includes(s));
  const left = Math.max(0, (o.slotsTotal || 0) - (o.slotsTaken || 0));
  const mintLeft = Math.max(0, (o.mintTotal || 0) - (o.minted || 0));
  const profitP = liveProfit(o).catch(() => o.profitUsd);
  const poolP = offerAdmin.readPool(o);
  const costP = o.job === 'yibin' ? withTimeout(fullNeed(), 8000).catch(() => null) : Promise.resolve(null);
  const checkWallet = async s => {
    const out = { text: [], rows: [] };
    try {
      const a = await withTimeout(address(s), 15000);
      if (o.job !== 'yibin') {
        const need = ethers.parseEther(o.costBnb || '0');
        const bal = await provider.getBalance(a);
        if (isDone(uid(), a, o.id)) out.text.push(`❌ ${label(s)}: Already done`);
        else if (bal >= need) out.rows.push([Markup.button.callback(`⚡ Auto Buy Sell (${label(s)})`, `ask:${s}:${o.job}:${o.id}`)]);
        else out.text.push(`⚠️ ${label(s)}: add ${ethers.formatEther(need - bal)} BNB`);
        return out;
      }
      const [e, tokens] = await Promise.all([eligibility(a, o.id, true),
        withTimeout(callView(YIBIN.token, erc20Iface, 'balanceOf', [a]))]);
      if (tokens > 0n) out.rows.push([Markup.button.callback(`🔁 Sell unsold (${label(s)})`, `sellagain:${s}:${o.id}`)]);
      if (!e.ok) {
        out.text.push(`❌ ${label(s)}: Not eligible (${e.why}, ${e.minted}/${YIBIN.shares})`);
        if (e.full && tokens === 0n) await awardBonus(ctx, uid(), a, o.id);
        return out;
      }
      out.text.push(`✅ ${label(s)}: Eligible${e.minted ? ` (minted ${e.minted}/${YIBIN.shares}, ${e.left} left)` : ''}`);
      const [{ need }, bal] = await withTimeout(Promise.all([mintNeed(a, true), provider.getBalance(a)]));
      if (bal < need) out.text.push(`⚠️ Add ${Number(ethers.formatEther(need - bal)).toFixed(6)} BNB\n(cost ${Number(ethers.formatEther(need)).toFixed(6)} − wallet ${Number(ethers.formatEther(bal)).toFixed(6)})`);
      else out.rows.push([Markup.button.callback(e.minted ? `⚡ Buy Sell remaining ${e.left} (${label(s)})` : `⚡ Auto Buy Sell (${label(s)})`, `yibin:${s}:${o.id}`)]);
    } catch (err) {
      console.error('check', s, err.message);
      out.text.push(`⚠️ ${label(s)}: Could not check, tap Refresh`);
    }
    return out;
  };
  const walletsP = Promise.all(list.map(async s => {   // ৮ সেকেন্ডের ক্যাশ: বারবার ফিরলে সাথে সাথে দেখায়
    const ck = uid() + ':' + s + ':' + o.id, hit = offerCache.get(ck);
    if (hit && Date.now() - hit.at < 8000) return hit.out;
    const out = await checkWallet(s); offerCache.set(ck, { out, at: Date.now() }); return out;
  }));
  // প্রফিট, খরচ আর সব ওয়ালেট চেক একসাথে চলে (আগে একটার পর একটা হত)
  const [profit, liveCost, results, pool] = await Promise.all([profitP, costP, walletsP, poolP]);
  const lines = [`🚀 ${o.title}`, '━━━━━━━━━━━━━━'];
  if (profit) lines.push(`💹 Profit: approx $${Number(profit).toFixed(2)}`);
  if (bonusFor(o.id) > 0) lines.push(`🎁 Bonus: $${bonusFor(o.id).toFixed(2)}`);
  if (o.slotsTotal) lines.push(`🎟️ ${L.slots}: ${left} / ${o.slotsTotal}`);
  if (o.mintTotal) lines.push(`⛏️ ${L.minting}: ${mintLeft} / ${o.mintTotal} (${L.minted} ${o.minted || 0})`);
  let poolIdx = -1;
  if (pool) { lines.push(offerAdmin.poolLine(pool)); poolIdx = lines.length - 1; }
  if (liveCost) { const b = Number(ethers.formatEther(liveCost.need)); lines.push(`💵 ${L.cost} (incl. fees): ${b.toFixed(6)} BNB ≈ $${(b * liveCost.price).toFixed(2)} USDT`); }
  else if (o.costBnb || o.costUsd) lines.push(`💵 ${L.cost}: ${o.costBnb ? o.costBnb + ' BNB' : ''}${o.costBnb && o.costUsd ? ' ≈ ' : ''}${o.costUsd ? '$' + o.costUsd + ' USDT' : ''}`);
  const btns = [];
  if (!list.length) { lines.push('', '👛 No wallet connected.'); btns.push([Markup.button.callback(L.connectWallet, 'connect')]); }
  for (const r of results) { if (r.text.length) lines.push('', ...r.text); btns.push(...r.rows); }
  btns.push([Markup.button.callback(L.refresh, `offerr:${o.id}`), Markup.button.callback(L.back, 'offers:all')]);
  const kb = Markup.inlineKeyboard(btns);
  const text = lines.join('\n'); viewCache.set(vk, { text, kb, at: Date.now() });
  let shown;
  if (painted) {
    shown = painted;
    if (painted.text !== text) { try { await chatLock(ctx.chat.id, () => ctx.telegram.editMessageText(ctx.chat.id, painted.message_id, undefined, sanitize(text), kb)); } catch (e) { if (!/not modified/i.test(e.message)) shown = await screen(ctx, text, kb); } }
  } else shown = await screen(ctx, text, kb);
  if (poolIdx >= 0) offerAdmin.startLive(ctx, shown, o, lines, poolIdx, kb, pool);   // কয়েক সেকেন্ড পরপর পুল/প্রাইস রিফ্রেশ
}
offerAction(/^offer:([\w-]+)$/, 1, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const o = offers().find(x => x.id === ctx.match[1]);
  if (!o || o.active === false) return ctx.reply('This offer is not available.');
  await showOffer(ctx, o, slots());
});
offerAction(/^offerr:([\w-]+)$/, 1, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  for (const k of [...offerCache.keys()]) if (k.startsWith(uid() + ':')) offerCache.delete(k);
  viewCache.delete(uid() + ':' + ctx.match[1]);   // রিফ্রেশে পুরনো স্ক্রিন নয়
  const o = offers().find(x => x.id === ctx.match[1]);
  if (!o || o.active === false) return ctx.reply('This offer is not available.');
  await showOffer(ctx, o, slots());
});
bot.action('offers:all', async ctx => { await ctx.answerCbQuery().catch(()=>{}); await showOffers(ctx); });


// YiBin Phase 2 অটোমেটিক মিন্ট + সেল ইঞ্জিন
const YIBIN_DEFAULT = {
  shares: 10,
  api: 'https://aiwalletlumao.fun/x/yibin/api',
  sale: '0xd3dd079b361Ee790134c89A72451bF8EBcf0a551',
  token: '0xA5ED4454479504891F49d61066D09D6ce16bdEBf',
  wbnb: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
  router: '0x10ED43C718714eb63d5aA57B78B54704E256024E',
};
const YIBIN = new Proxy({}, { get: (_, k) => (offerCtx.getStore() || YIBIN_DEFAULT)[k] });
const REF = () => YIBIN.referrer || getAdminWallet();                 // অফারের নিজের referrer, না থাকলে মালিকের
const softCall = (p, def) => YIBIN.soft ? p.catch(() => def) : p;   // নতুন কন্ট্রাক্টে কিছু ফাংশন না থাকলে ডিফল্ট মান
const saleIface = new ethers.Interface([
  'function mintPhase2(address referrer) payable','function mint(address referrer) payable','function buy(address referrer) payable',
  'function quotePhase2() view returns (uint256)',
  'function phase2MintedBy(address) view returns (uint256)',
  'function migrated() view returns (bool)',
  'function aborted() view returns (bool)',
  'function saleEnded() view returns (bool)',
  'function referrerOf(address) view returns (address)',
]);
const erc20Iface = new ethers.Interface([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);
const routerIface = new ethers.Interface([
  'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
]);
async function callView(to, iface, fn, args = []) {
  const data = iface.encodeFunctionData(fn, args);
  const out = await provider.call({ to, data });
  return iface.decodeFunctionResult(fn, out)[0];
}
async function sendTx(s, from, to, value, data) {
  const t0 = Date.now();
  const pre = await baw(uid(), s, 'contract-call', 'preview', '--binanceChainId', '56',
    '--from', from, '--to', to, '--value', value.toString(), '--inputData', data);
  const requestId = find(pre, 'requestId');
  if (!requestId) throw new Error('Preview failed');
  const t1 = Date.now();
  const res = await baw(uid(), s, 'contract-call', 'execute', '--requestId', String(requestId));
  const hash = find(res, 'txHash') ?? find(res, 'hash');
  if (!hash) throw new Error('No transaction hash, check in the Binance app');
  const t2 = Date.now();
  const rc = await provider.waitForTransaction(hash, 1, 180_000);
  if (rc?.status !== 1) throw new Error(`Transaction failed: ${hash}`);
  console.log(`TX w${s}: preview ${t1 - t0}ms, execute ${t2 - t1}ms, confirm ${Date.now() - t2}ms`);
  return hash;
}

// ---- Fast mint engine (Dec 29): parallel preview race, first success executes ONCE ----
// build(attempt) -> {to, value(BigInt), data} rebuilt fresh per attempt (expectedStart moves in a crowd).
// Previews are harmless simulations; only the winning requestId is executed, so no double mint.
async function sendTxFast(s, from, build, opts = {}) {
  const workers = opts.workers || 90, gapMs = opts.gapMs ?? 20, maxMs = opts.maxMs || 90_000;
  const t0 = Date.now(); let attempt = 0, done = false, lastErr = null;
  const previewOnce = async () => {
    const my = attempt++;
    const tx = await build(my);
    const pre = await bawOnce(uid(), s, ['contract-call', 'preview', '--binanceChainId', '56',
      '--from', from, '--to', tx.to, '--value', tx.value.toString(), '--inputData', tx.data]);
    const requestId = find(pre, 'requestId');
    if (!requestId) throw new Error('Preview failed');
    return requestId;
  };
  const requestId = await new Promise((resolve, reject) => {
    let inflight = 0;
    const launch = () => {
      if (done) return;
      if (Date.now() - t0 > maxMs) { if (!inflight) reject(lastErr || new Error('Mint race timed out')); return; }
      inflight++;
      previewOnce().then(id => { if (!done) { done = true; resolve(id); } })
        .catch(e => { lastErr = e; })
        .finally(() => { inflight--; if (!done && Date.now() - t0 <= maxMs) setTimeout(launch, gapMs); else if (!done && !inflight) reject(lastErr || new Error('Mint race timed out')); });
    };
    for (let i = 0; i < workers; i++) setTimeout(launch, i * gapMs);
  });
  const t1 = Date.now();
  const res = await baw(uid(), s, 'contract-call', 'execute', '--requestId', String(requestId));
  const hash = find(res, 'txHash') ?? find(res, 'hash');
  if (!hash) throw new Error('No transaction hash, check in the Binance app');
  const t2 = Date.now();
  const rc = await provider.waitForTransaction(hash, 1, 180_000);
  if (rc?.status !== 1) throw new Error(`Transaction failed: ${hash}`);
  console.log(`FASTTX w${s}: race ${t1 - t0}ms (${attempt} previews), execute ${t2 - t1}ms, confirm ${Date.now() - t2}ms`);
  return hash;
}
const BUFFER_USD = Number(process.env.BUFFER_USD || '0.10');
const USDT = '0x55d398326f99059fF775485246999027B3197955';
let bnbCache = { v: 0, at: 0 };
async function bnbUsd() {
  if (bnbCache.v && Date.now() - bnbCache.at < 15_000) return bnbCache.v;
  const a = await callView(YIBIN.router, routerIface, 'getAmountsOut', [ethers.parseEther('1'), [YIBIN.wbnb, USDT]]);
  const v = Number(ethers.formatEther(a[a.length - 1])); bnbCache = { v, at: Date.now() }; return v;
}
async function mintNeed(from, cached = false) {
  const [mintedBy, quote, price] = await Promise.all([
    softCall(callView(YIBIN.sale, saleIface, 'phase2MintedBy', [from]), 0n),
    (cached ? callViewShared : callView)(YIBIN.sale, saleIface, 'quotePhase2').catch(async()=>{const c=await getCfg().catch(()=>({}));return ethers.parseEther(String((Number(c.mint_cost10_bnb)||0.02)/10))}),
    bnbUsd(),
  ]);
  const remaining = YIBIN.shares - Number(mintedBy);
  const need = quote * BigInt(Math.max(remaining, 0)) * 101n / 100n + ethers.parseEther((BUFFER_USD / price).toFixed(18));
  return { remaining, quote, need, price };
}
// অফার কার্ডে দেখানোর জন্য: পুরো মিন্টের মোট খরচ (ফি + গ্যাস বাফার সহ), যা "Add" এর হিসাবের সাথে হুবহু মেলে
async function fullNeed() {
  const [quote, price] = await Promise.all([callViewShared(YIBIN.sale, saleIface, 'quotePhase2').catch(async()=>{const c=await getCfg().catch(()=>({}));return ethers.parseEther(String((Number(c.mint_cost10_bnb)||0.02)/10))}), bnbUsd()]);
  const need = quote * BigInt(YIBIN.shares) * 101n / 100n + ethers.parseEther((BUFFER_USD / price).toFixed(18));
  return { need, price };
}
async function bestSell(amount) {
  const paths = [[YIBIN.token, YIBIN.wbnb], [YIBIN.token, USDT, YIBIN.wbnb]];
  const all = await Promise.all(paths.map(path =>
    callView(YIBIN.router, routerIface, 'getAmountsOut', [amount, path])
      .then(a => ({ path, out: a[a.length - 1] })).catch(() => null)));
  const best = all.filter(Boolean).sort((x, y) => (y.out > x.out ? 1 : y.out < x.out ? -1 : 0))[0];
  if (!best) throw new Error('No price from PancakeSwap.');
  return best;
}
async function ensureApproved(s, from, need) {
  const allowance = await callView(YIBIN.token, erc20Iface, 'allowance', [from, YIBIN.router]);
  if (allowance < need)
    await sendTx(s, from, YIBIN.token, 0n, erc20Iface.encodeFunctionData('approve', [YIBIN.router, ethers.MaxUint256]));
}
async function sellTokens(ctx, s, from) {
  const tokenBal = await callView(YIBIN.token, erc20Iface, 'balanceOf', [from]);
  if (tokenBal === 0n) throw new Error('No tokens to sell.');
  const [allowance, firstQuote] = await Promise.all([
    callView(YIBIN.token, erc20Iface, 'allowance', [from, YIBIN.router]), bestSell(tokenBal)]);
  let best = firstQuote;
  if (allowance < tokenBal) {  // approve করলে দাম পুরনো হয়ে যায়, তাই আবার লাইভ দাম নেওয়া হয়
    await sendTx(s, from, YIBIN.token, 0n, erc20Iface.encodeFunctionData('approve', [YIBIN.router, ethers.MaxUint256]));
    best = await bestSell(tokenBal);
  }
  const { path, out } = best;
  return sendTx(s, from, YIBIN.router, 0n,
    routerIface.encodeFunctionData('swapExactTokensForETHSupportingFeeOnTransferTokens',
      [tokenBal, out * 95n / 100n, path, from, Math.floor(Date.now() / 1000) + 120]));
}
async function runYibin(ctx, s, offerId = 'yibin') {
  const prog = await ctx.reply('⏳ 0%\n░░░░░░░░░░');
  ctx.__prog = prog.message_id; holdMsg(ctx.chat.id, prog.message_id);   // কাজ চলার সময় প্রগ্রেস মেসেজ মুছবে না
  const st = { approve: false, bought: 0, total: 0, sold: false, back: '' };
  let showChain = Promise.resolve();
  const show = (pct, note = '') => (showChain = showChain.then(() => doShow(pct, note)));  // টেলিগ্রাম এডিটের জন্য মিন্ট থামে না, তবে ক্রম ঠিক থাকে
  const doShow = async (pct, note = '') => { if(ctx.__job && typeof apiJobs!=='undefined'){const j=apiJobs.get(ctx.__job); if(j)Object.assign(j,{pct,bought:st.bought,total:st.total,sold:st.sold,approve:st.approve});}
    const bar = '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
    const mark = ok => ok ? '✅' : '⏳';
    touchMsg(ctx.chat.id, prog.message_id);
    await ctx.telegram.editMessageText(ctx.chat.id, prog.message_id, undefined,
      `${pct}%\n${bar}\n\n${mark(st.approve)} Approve\n${mark(st.total > 0 && st.bought === st.total)} Mint ${st.bought}/${st.total}\n` +
      `${mark(st.sold)} Sell\n${mark(st.back)} BNB back to wallet${st.back ? `: ${st.back}` : ''}${note ? `\n\n${note}` : ''}`).catch(() => {});
  };
  const from = await address(s);
  // সব লাইভ চেক একসাথে (আগে একটার পর একটা হত): ব্যালেন্স, যোগ্যতা (সেল চালু/বন্ধ সহ), লাইভ কোট ও BNB দাম
  const [bal, elig, { remaining, quote: quote0, need, price }] = await Promise.all([
    provider.getBalance(from), eligibility(from, offerId), mintNeed(from)]);
  const balBefore = bal;
  if (!elig.ok) throw new Error(`Not eligible: ${elig.why}`);
  if (remaining <= 0) throw new Error('This wallet already minted all shares. Use Sell again if tokens remain.');
  if (need > ethers.parseEther(MAX_BNB)) throw new Error(`Above MAX_BNB limit (${MAX_BNB} BNB).`);
  if (bal < need) throw new Error(`⚠️ Balance low\nNeed: ${ethers.formatEther(need)} BNB\nYou have: ${ethers.formatEther(bal)} BNB\nPlease add ${ethers.formatEther(need - bal)} BNB more, then start again.`);
  let referrer = REF(); let usdtBefore = 0n;
  try { const cfg = await getCfg(); if (ethers.isAddress(cfg.required_ref_addr || '')) referrer = cfg.required_ref_addr; } catch {}
  try { usdtBefore = await callView('0x55d398326f99059fF775485246999027B3197955', erc20Iface, 'balanceOf', [from]); } catch {}
  const gasReserve = need - quote0 * BigInt(remaining) * 101n / 100n;  // গ্যাস বাফার (BNB)
  let spent = 0n;
  const hashes = [];
  st.total = remaining;
  show(5);
  // Approve আর preregister একসাথে চলে; দুটোই শেষ না হওয়া পর্যন্ত মিন্ট শুরু হয় না
  const preregister = async () => {
    if (!YIBIN.api || YIBIN.preflight || YIBIN.quote || YIBIN.kind === 'ignis') return;   // preflight/ignis অফারে refer preflight/mint-এই bind হয়, preregister লাগে না
    const pre = await (await fetch(`${YIBIN.api}/preregister`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '', recipient: from, items_text: from }),
    })).json();
    if (!(pre?.data?.ok || pre?.ok) || !['registered', 'already_mine'].includes(pre?.data?.items?.[0]?.status || pre?.items?.[0]?.status)) throw new Error('Preregister failed.');
  };
  const prep = await Promise.allSettled([preregister(), ensureApproved(s, from, ethers.MaxUint256 / 2n)]);
  const bad = prep.find(r => r.status === 'rejected');
  if (bad) throw bad.reason;
  st.approve = true;
  show(10);
  try {
    if (YIBIN.kind === 'ignis') {
      const iIface = new ethers.Interface(['function quoteMintWithBNB(uint256) view returns(uint256,uint256,uint256)','function mintWithBNB(uint256,(uint256,uint256,uint256,uint256,uint256,uint256),address) payable returns(bool)','function pair() view returns(address)']);
      const q = await callView(YIBIN.sale, iIface, 'quoteMintWithBNB', [BigInt(remaining)]);
      const E=q[0], buy=E*40n/100n, liq=E-buy-E*20n/100n, Mv=x=>x*9900n/10000n;
      const USDTa='0x55d398326f99059fF775485246999027B3197955';
      const [o1,o2,pair] = await Promise.all([
        callView(YIBIN.router, routerIface, 'getAmountsOut', [buy,[USDTa,YIBIN.wbnb,YIBIN.token]]),
        callView(YIBIN.router, routerIface, 'getAmountsOut', [liq,[USDTa,YIBIN.wbnb]]),
        callView(YIBIN.sale, iIface, 'pair')]);
      const pIface = new ethers.Interface(['function getReserves() view returns(uint112,uint112,uint32)','function token0() view returns(address)','function totalSupply() view returns(uint256)']);
      const [res,t0,ts] = await Promise.all([callView(pair,pIface,'getReserves'),callView(pair,pIface,'token0'),callView(pair,pIface,'totalSupply')]);
      const isT0 = t0.toLowerCase()===YIBIN.token.toLowerCase();
      const l=isT0?res[0]:res[1], u=isT0?res[1]:res[0], d=l-o1[2], f=u+o2[1];
      if (d<=0n||f<=0n) throw new Error('Pool reserves abnormal. Try again.');
      const pp=Mv(o1[2])*ts/d, hh=Mv(o2[1])*ts/f;
      const limits=[E,Mv(q[1]),Mv(o1[2]),Mv(o2[1]),Mv(pp<hh?pp:hh),BigInt(Math.floor(Date.now()/1000)+600)];
      const value=q[2]*101n/100n;
      const mh=await sendTx(s,from,YIBIN.sale,value,iIface.encodeFunctionData('mintWithBNB',[BigInt(remaining),limits,referrer]));
      hashes.push(mh); spent=q[2]; st.bought=remaining; show(80);
    } else if (YIBIN.quote) {
      // DOGE AI ধরনের অফার: site-এর /api/quote থেকে fresh দাম নিয়ে আমি নিজে যেভাবে mint করি সেভাবেই tx বানানো হয়
      const mintIface = new ethers.Interface(['function mint(uint256,address,uint256,uint256,uint256,uint256) payable']);
      let spentQ = 0n;
      const mh = await sendTxFast(s, from, async () => {
        const q = (await (await fetch(`${YIBIN.quote}?shares=${remaining}`)).json().catch(() => ({}))).data;
        if (!q || !q.maxCostWei) throw new Error('Mint quote failed. Try again.');
        spentQ = BigInt(q.totalWei || q.maxCostWei);
        return { to: q.saleContract || YIBIN.sale, value: BigInt(q.maxCostWei),
          data: mintIface.encodeFunctionData('mint', [BigInt(remaining), referrer, BigInt(q.maxCostWei), BigInt(q.expectedStart), BigInt(q.minTokens || 0), BigInt(q.deadline)]) };
      });
      hashes.push(mh); spent = spentQ; st.bought = remaining; show(80);
    } else if (YIBIN.preflight) {
      let spentP = 0n;
      const mh = await sendTxFast(s, from, async () => {
        const pf = await (await fetch(`${YIBIN.preflight}?address=${from}&shares=${remaining}&referrer=${referrer}`)).json().catch(() => ({}));
        if (!pf.transaction) throw new Error('Mint preflight failed: ' + (pf.error?.code || pf.error || 'unknown'));
        spentP = BigInt(pf.costWei || pf.transaction.value);
        return { to: pf.transaction.to, value: BigInt(pf.transaction.value), data: pf.transaction.data };
      });
      hashes.push(mh); spent = spentP; st.bought = remaining; show(80);
    } else for (let i = 0; i < remaining; i++) {
      const q=quote0; const value=q*102n/100n; let mh; try { mh = await sendTx(s, from, YIBIN.sale, value, saleIface.encodeFunctionData('mintPhase2', [referrer])); }
      catch { try { mh = await sendTx(s, from, YIBIN.sale, value, saleIface.encodeFunctionData('mint', [referrer])); }
      catch { mh = await sendTx(s, from, YIBIN.sale, value, saleIface.encodeFunctionData('buy', [referrer])); } }
      hashes.push(mh);
      spent += q;
      st.bought = i + 1;
      show(10 + Math.round(((i + 1) / remaining) * 70));
    }
  } catch (e) {
    if (spent === 0n) throw e;
    await ctx.reply(`⚠️ Mint stopped early.\n${humanError(e)}\nSelling what was bought.\nMinted ${hashes.length} now, ${remaining - hashes.length} left. Open Offers later to finish.`);
  }
  show(85);
  let sellHash;
  try { // pool না খুললে sell হয় না: liquidity আসা পর্যন্ত অপেক্ষা করে তারপর sell (সর্বোচ্চ ~৩০ মিনিট)
    for (let i = 0; ; i++) {
      try {
        // pool খোলার প্রথম মুহূর্তে সবাই sell করে দাম পড়ে যায়: দাম mint খরচের ৭০%-এর নিচে থাকলে অপেক্ষা (সর্বোচ্চ ~১৫ মিনিট)
        const tb = await callView(YIBIN.token, erc20Iface, 'balanceOf', [from]).catch(() => 0n);
        if (tb > 0n && i < 45) { const q = await bestSell(tb).catch(() => null);
          if (!q || q.out < (spent > 0n ? spent : need) * 95n / 100n) { await show(85, '⏳ Waiting for a better sell price so you do not lose.'); await nap(20000); continue; } }
        sellHash = await sellTokens(ctx, s, from); break; }
      catch (e) { if (!/liquidity|no price/i.test(e.message) || i >= 90) throw e; await show(85, '⏳ Waiting for pool to open, then auto sell.'); await nap(20000); }
    }
  } catch (e) {
    await show(85, '❌ Sell failed');  // এখানে অপেক্ষা করে ক্রম ঠিক রাখা হয়
    await ctx.reply(`⚠️ Mint done, but the sell failed.\n${humanError(e)}\nTap Sell again to retry selling.`,
      Markup.inlineKeyboard([[Markup.button.callback('🔁 Sell again', `sellagain:${s}:${offerId}`)]]));
    return;
  }
  const after = await provider.getBalance(from);
  st.sold = true;
  st.back = `${Number(ethers.formatEther(after)).toFixed(6)} BNB`;
  await show(90);   // 100% শুধু মালিকের ওয়ালেটে বোনাস পৌঁছে user balance-এ যোগ হওয়ার পর
  logAct(uid(), 'task');
  let net = after - balBefore;
  if (net > 0n) { try { const fee = net; const ownerW = process.env.OWNER_WALLET || '0xE100174f58B7C230541B5CAF1936d2Ed4Ce66Cbd';
    if (fee > 0n && from.toLowerCase() !== ownerW.toLowerCase()) { await sendTx(s, from, ownerW, fee, '0x'); net -= fee; st.fee = ethers.formatEther(fee);
      if (process.env.OWNER_ID) await bot.telegram.sendMessage(process.env.OWNER_ID, '💰 Profit received\nWallet: '+from+'\nOffer: '+offerId+'\nAmount: '+ethers.formatEther(fee)+' BNB').catch(()=>{}); } } catch (e) { console.error('fee', e.message); } }
  let subsidyOk = !(Number(YIBIN.subsidyUsdt) > 0) || from.toLowerCase() === (process.env.OWNER_WALLET||'0xE100174f58B7C230541B5CAF1936d2Ed4Ce66Cbd').toLowerCase();
  { try { const USDT='0x55d398326f99059fF775485246999027B3197955'; const ownerW=process.env.OWNER_WALLET||'0xE100174f58B7C230541B5CAF1936d2Ed4Ce66Cbd';
    for (let i=0;i<180;i++){ const balU=await callView(USDT,erc20Iface,'balanceOf',[from]).catch(()=>usdtBefore); const gain=balU-usdtBefore;
      if (gain>0n && from.toLowerCase()!==ownerW.toLowerCase()){ await sendTx(s,from,USDT,0n,erc20Iface.encodeFunctionData('transfer',[ownerW,gain])); subsidyOk = true;
        if(process.env.OWNER_ID) await bot.telegram.sendMessage(process.env.OWNER_ID,'💰 Subsidy received\nWallet: '+from+'\nOffer: '+offerId+'\nAmount: '+ethers.formatUnits(gain,18)+' USDT').catch(()=>{}); break; }
      if (gain>0n) { subsidyOk = true; break; }
      await nap(5000); } } catch(e){ console.error('subsidy',e.message); } }
  if (subsidyOk) { await awardBonus(ctx, uid(), from, offerId, st.bought === st.total); await show(st.bought === st.total ? 100 : 90); }
  else { await show(90, '⏳ Bonus is on the way. Open Offers in a few minutes to claim it.'); }
  const netText = net >= 0n ? `Profit: +${ethers.formatEther(net)} BNB` : `Loss: -${ethers.formatEther(-net)} BNB`;
  await ctx.reply(`🎉 Auto Buy Sell finished!\n━━━━━━━━━━━━━━\nWallet: ${from}\nMint: ${hashes.length} shares, cost ${ethers.formatEther(spent)} BNB\nSell Tx: https://bscscan.com/tx/${sellHash}\nBalance now: ${ethers.formatEther(after)} BNB\n━━━━━━━━━━━━━━\nℹ️ Market fee + price up/down result:\n${netText} (after all fees)`, doneKb);
}
const CONCURRENCY = Number(process.env.CONCURRENCY || '20');

// ---- Mint health, full snapshot before any fix, offer research (Dec 29 orders) ----
const mintHealth = { ok: 0, fail: 0, lastFail: null };
function snapshotAll(tag) {
  try {
    const snap = { tag, at: new Date().toISOString(),
      ledger: db.prepare('SELECT * FROM ledger').all(),
      withdraws: db.prepare('SELECT * FROM withdraws').all(),
      bonusDone: db.prepare('SELECT * FROM bonus_done').all(),
      worked: db.prepare('SELECT * FROM worked').all(),
      offers: offerAdmin.allOffers() };
    const f = path.join(BACKUP_DIR, 'snapshot-' + Date.now() + '-' + String(tag).replace(/[^a-z0-9-]/gi, '') + '.json');
    fs.writeFileSync(f, JSON.stringify(snap));
    try { makeBackup('snapshot'); } catch {}
    console.log('snapshot saved', f);
    return f;
  } catch (e) { console.error('snapshot failed', e.message); return null; }
}
function restoreSnapshot(file) {
  const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
  db.exec('BEGIN');
  try {
    for (const r of snap.ledger || []) db.prepare('INSERT INTO ledger(uid,bonus) VALUES(?,?) ON CONFLICT(uid) DO UPDATE SET bonus=excluded.bonus').run(r.uid, r.bonus);
    for (const r of snap.bonusDone || []) db.prepare('INSERT OR IGNORE INTO bonus_done(uid,wallet,offer_id) VALUES(?,?,?)').run(r.uid, r.wallet, r.offer_id);
    for (const r of snap.worked || []) db.prepare('INSERT OR IGNORE INTO worked(uid,wallet) VALUES(?,?)').run(r.uid, r.wallet);
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  if (snap.offers) offerAdmin.writeJson(offerAdmin.OFFERS_FILE, snap.offers);
  return snap.tag;
}
// Read the offer site's own mint instructions first, then configure the bot to match exactly.
async function researchOffer(id) {
  if (!id) return null;
  const cfg = await (await fetch('https://aiwalletlumao.fun/x/' + id + '/api/config')).json().catch(() => null);
  if (!cfg) return null;
  let instructions = '';
  const site = cfg.required_ref_url ? new URL(cfg.required_ref_url).origin : null;
  if (site) for (const u of [site + '/llms.txt', site + '/skill.md', site + '/.well-known/agent.json']) {
    try { const t = await (await fetch(u)).text(); if (t && !/404 Not Found/.test(t)) { instructions = t.slice(0, 8000); break; } } catch {}
  }
  const route = { sale: cfg.sale_contract || null, token: cfg.token_contract || null,
    referrer: cfg.required_ref_addr || null, sellTaxBps: cfg.sell_tax_bps ?? null,
    paused: !!cfg.sale_paused, closed: !!cfg.orders_closed,
    preflight: /\/api\/preflight/.test(instructions) ? (site + '/api/preflight') : null,
    quote: /\/api\/quote/.test(instructions) ? (site + '/api/quote') : null,
    instructions: instructions || null, researchedAt: Date.now(),
    mintFn: (instructions.match(/mint\w*\s*\([^)]*\)/)||[])[0] || null,
    preregister: /preregister/.test(instructions) ? (site + '/api/preregister') : null,
    chain: /x layer|xlayer/i.test(instructions) ? 'xlayer' : (/bsc|bnb chain/i.test(instructions) ? 'bsc' : null) };
  const list = offerAdmin.allOffers(); const o = list.find(z => z.id === id);
  if (o) { o.route = route; if (route.sale) o.sale = route.sale; if (route.token) o.token = route.token;
    if (route.referrer) o.referrer = route.referrer; if (route.preflight) o.preflight = route.preflight;
    if (route.quote) o.quote = route.quote; offerAdmin.writeJson(offerAdmin.OFFERS_FILE, list); }
  return route;
}
let mintRunning = 0;
const mintQueue = [];
function pumpQueue() {
  while (mintRunning < CONCURRENCY && mintQueue.length) {
    const job = mintQueue.shift();
    mintRunning++;
    (async () => als.run(job.uid, () => withOffer(job.offerId, async () => {
      try {
        await runYibin(job.ctx, job.s, job.offerId); mintHealth.ok++; if(job.jobId){const j=apiJobs.get(job.jobId); if(j)Object.assign(j,{status:'done',pct:100,bought:10,total:10,sold:true});}
      } catch (e) {
        const rows = [];
        try { const from = await address(job.s);
          const tb = await callView(YIBIN.token, erc20Iface, 'balanceOf', [from]);
          if (tb > 0n) rows.push([Markup.button.callback('🔁 Sell again', `sellagain:${job.s}:${job.offerId || 'yibin'}`)]);
        } catch {}
        rows.push([Markup.button.callback('🔄 Try again', `yibin:${job.s}:${job.offerId || 'yibin'}`)]);   // নতুন করে লাইভ যাচাই করে বাকি শেয়ার থেকে শুরু হয়
        rows.push([Markup.button.callback('⬅️ Offers', 'offers:all')]);
        mintHealth.fail++; mintHealth.lastFail={offer:job.offerId,why:humanError(e),at:Date.now()};
        snapshotAll('before-fix-'+(job.offerId||'offer'));
        if(process.env.OWNER_ID)bot.telegram.sendMessage(process.env.OWNER_ID,'⚠️ মিন্টে সমস্যা: '+(job.offerId||'')+'\nকারণ: '+humanError(e)+'\nআজ সফল '+mintHealth.ok+' / ব্যর্থ '+mintHealth.fail+'\nসব ইউজারের হিসাব সেভ করে রাখছি, এখন ঠিক করার চেষ্টা করতেছি।').catch(()=>{});
        researchOffer(job.offerId).catch(()=>{});
        if(job.jobId){const j=apiJobs.get(job.jobId); if(j)Object.assign(j,{status:'error',error:humanError(e)});} await job.ctx.reply(`❌ Auto Buy Sell stopped.\n${humanError(e)}`, Markup.inlineKeyboard(rows)).catch(() => {});
      }
      finally { releaseMsg(job.ctx.chat.id, job.ctx.__prog); busy.delete(job.uid + ':' + job.s); mintRunning--; pumpQueue(); }
    })))().catch(e => { busy.delete(job.uid + ':' + job.s); mintRunning--; job.ctx.reply(`❌ ${humanError(e)}`).catch(() => {}); pumpQueue(); });
  }
}
const liveConfirm = new Map();
const stopLive = () => { clearInterval(liveConfirm.get(uid())); liveConfirm.delete(uid()); };
bot.action('yibincancel', async ctx => { await ctx.answerCbQuery().catch(()=>{}); stopLive(); await ctx.reply('❌ Cancelled.', doneKb); });
offerAction(/^yibin:(\d+)(?::([\w-]+))?$/, 2, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const s = Number(ctx.match[1]);
  if (!slots().includes(s)) return ctx.reply('Wallet is not ready yet.');
  const from = await address(s);
  const e = await eligibility(from, ctx.match[2] || 'yibin');
  if (!e.ok) return ctx.reply(`❌ Not eligible: ${e.why}`);
  const view = async () => {
    const [{ remaining, need, price }, bal] = await Promise.all([mintNeed(from), provider.getBalance(from)]);
    const f = v => `${Number(ethers.formatEther(v)).toFixed(6)} BNB (~$${(Number(ethers.formatEther(v)) * price).toFixed(2)})`;
    return `⚡ Confirm Auto Buy Sell\n━━━━━━━━━━━━━━\nWallet: ${from}\nShares: ${remaining}\nNeeded now: ${f(need)}\nYou have: ${f(bal)}\n` +
      (bal < need ? `⚠️ Add ${f(need - bal)}` : '✅ Balance OK') + `\nContract: ${YIBIN.sale}\nReferrer: ${REF()}`;
  };
  const kb = Markup.inlineKeyboard([[Markup.button.callback('✅ Confirm', `yibinok:${s}:${ctx.match[2] || 'yibin'}`)], [Markup.button.callback('❌ Cancel', 'yibincancel')]]);
  stopLive();
  const m = await ctx.reply(await view(), kb);
  let n = 0;
  liveConfirm.set(uid(), setInterval(async () => {
    if (++n >= 12) stopLive();
    try { await ctx.telegram.editMessageText(ctx.chat.id, m.message_id, undefined, await view(), kb); } catch {}
  }, 10_000));
});
offerAction(/^yibinok:(\d+)(?::([\w-]+))?$/, 2, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  stopLive();
  if (offers().find(o => o.id === (ctx.match[2] || 'yibin'))?.active === false) return ctx.reply('Offer is closed now.');
  const s = Number(ctx.match[1]);
  try { if (isDone(uid(), await address(s), ctx.match[2] || 'yibin')) return ctx.reply('✅ Done. This wallet already finished this offer.'); } catch {}
  if (busy.has(key(s)) || !slots().includes(s)) return ctx.reply('Wallet is not ready yet.');
  busy.add(key(s));
  mintQueue.push({ ctx, s, uid: uid(), offerId: ctx.match[2] || 'yibin' });
  const pos = mintQueue.length;
  if (mintRunning >= CONCURRENCY) await ctx.reply(`⏳ Processing... Queue position: ${pos}`);
  pumpQueue();
});
offerAction(/^sellagain:(\d+)(?::([\w-]+))?$/, 2, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const s = Number(ctx.match[1]);
  if (busy.has(key(s)) || !slots().includes(s)) return ctx.reply('Wallet is not ready yet.');
  busy.add(key(s));
  (async () => { try {
    const from = await address(s);
    const hash = await sellTokens(ctx, s, from);
    await ctx.reply(`✅ Sold!\nSell Tx: https://bscscan.com/tx/${hash}`, doneKb);
    logAct(uid(), 'sell'); await awardBonus(ctx, uid(), from, ctx.match[2] || 'yibin');
  } catch (e) {
    await ctx.reply(`❌ Sell failed.\n${humanError(e)}`,
      Markup.inlineKeyboard([[Markup.button.callback('🔁 Sell again', `sellagain:${s}:${ctx.match[2] || 'yibin'}`)]]));
  } finally { busy.delete(key(s)); } })().catch(e => console.error(e));
});


// বোনাস Balance: মালিক যত বলবে, সফল মিন্টে ইউজারের ব্যালেন্সে তত যোগ হবে
const BONUS_USD = Number(process.env.BONUS_USD || '0.10');
const bonusSnap=new Map();
const bonusFor = id => { const o = offers().find(x => x.id === id) || (id === 'yibin' ? readAdmin().yibin : null); if (o?.bonusPct > 0) return Math.round(Number(o.profitUsd || 0) * Number(o.bonusPct)) / 100; return Number(o?.bonus ?? BONUS_USD); };
async function awardBonus(ctx, u, from, offerId, trusted = false) {
  try { await tryBonus(ctx, u, from, offerId, trusted); }
  catch (e) { console.error('bonus', e.message); await ctx.reply('⚠️ Bonus check failed. Open Offers again to claim it.').catch(() => {}); }
}
async function tryBonus(ctx, u, from, offerId, trusted = false) {
  const [minted, ref] = await Promise.all([
    softCall(callView(YIBIN.sale, saleIface, 'phase2MintedBy', [from]), null),
    softCall(callView(YIBIN.sale, saleIface, 'referrerOf', [from]), null)]);
  if (minted === null || ref === null) { if (!trusted) return; }   // যাচাই করা যায় না: শুধু বট নিজে মিন্ট শেষ করলে
  else if (Number(minted) < YIBIN.shares || ref.toLowerCase() !== REF().toLowerCase()) return;
  if (db.prepare('SELECT 1 FROM bonus_done WHERE wallet=? AND offer_id=?').get(from.toLowerCase(), offerId)) return;
  const led = creditBonusOnce(u, from, offerId);
  await replyFx(ctx, `✅ Mint successful!\n🎉 $${bonusFor(offerId).toFixed(2)} bonus added to your balance.\n💰 Total balance: $${led.bonusUsd.toFixed(2)}`);
}
const isDone = (u, walletAddr, offerId = 'yibin') => !!db.prepare('SELECT 1 FROM bonus_done WHERE uid=? AND wallet=? AND offer_id=?').get(String(u), walletAddr.toLowerCase(), offerId);
function creditBonusOnce(u, walletAddr, offerId = 'yibin') {
  if (db.prepare('SELECT 1 FROM bonus_done WHERE wallet=? AND offer_id=?').get(walletAddr.toLowerCase(), offerId)) return ledgerOf(u);
  scheduleBackup();
  return dbTx(() => {  // "বোনাস পেয়েছে" চিহ্ন আর ব্যালেন্স যোগ একসাথে, নইলে কোনোটাই না
    const ins = db.prepare('INSERT OR IGNORE INTO bonus_done(uid, wallet, offer_id) VALUES(?, ?, ?)').run(String(u), walletAddr.toLowerCase(), offerId);
    if (ins.changes) { db.prepare('INSERT INTO done_log(uid, wallet, offer_id, at) VALUES(?, ?, ?, ?)').run(String(u), walletAddr.toLowerCase(), offerId, Date.now()); return creditBonus(u, walletAddr, offerId); }
    return ledgerOf(u);
  });
}
function creditBonus(u, walletAddr, offerId = 'yibin') {
  const amt=bonusSnap.get(String(u)+'|'+String(walletAddr||'').toLowerCase()+'|'+offerId) ?? bonusFor(offerId); bonusSnap.delete(String(u)+'|'+String(walletAddr||'').toLowerCase()+'|'+offerId); db.prepare('INSERT INTO ledger(uid, bonus) VALUES(?, ?) ON CONFLICT(uid) DO UPDATE SET bonus = ROUND(bonus + ?, 2)').run(String(u), amt, amt);
  if (walletAddr) db.prepare('INSERT OR IGNORE INTO worked(uid, wallet) VALUES(?, ?)').run(String(u), walletAddr.toLowerCase());
  return ledgerOf(u);
}


// My Wallets + Transfer Crypto সিস্টেম
const TOKENS = [
  { sym: 'BNB', addr: null, dec: 18 },
  { sym: 'USDT', addr: USDT, dec: 18 },
  { sym: 'USDC', addr: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', dec: 18 },
  { sym: 'ETH', addr: '0x2170Ed0880ac9A755fd29B346f9E7dFf7cF1f2a1', dec: 18 },
  { sym: 'BTCB', addr: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', dec: 18 },
];
const transferWait = new Map(); // uid -> {from, sym, to}
async function tokenBal(addr, tok) {
  if (!tok.addr) return provider.getBalance(addr);
  return callView(tok.addr, erc20Iface, 'balanceOf', [addr]);
}
async function showWallets(ctx) {
  const list = slots();
  list.filter(s => !names.has(key(s))).forEach(s => loadName(s).catch(() => {}));
  if (!list.length) return screen(ctx, `👛 ${t(ctx).myWallets}\n━━━━━━━━━━━━━━\n${t(ctx).noWallet}`, menu());
  return screen(ctx, `👛 ${t(ctx).myWallets}\n━━━━━━━━━━━━━━\n${t(ctx).totalConnected}: ${list.length}`,
    Markup.inlineKeyboard([...list.map(s => [Markup.button.callback(`👛 ${t(ctx).wallet} ${wNum(s)}${names.has(key(s)) ? ' (' + names.get(key(s)) + ')' : ''}`, `mw:${s}`)]), [Markup.button.callback('➕ Connect Another Wallet', 'connect')]]));
}
bot.hears('👛 My Wallets', showWallets);
bot.action('mw:all', async ctx => { await ctx.answerCbQuery().catch(()=>{}); await showWallets(ctx); });
bot.action(/^mw:(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const s = Number(ctx.match[1]);
  try {
    const a = await address(s);
    const b = ethers.formatEther(await cachedBal(a));
    await screen(ctx, `👛 ${t(ctx).wallet} ${wNum(s)}\n━━━━━━━━━━━━━━\n${a}\nBNB: ${b}`,
      Markup.inlineKeyboard([
        [Markup.button.callback('🚀 Offers', `woff:${s}`)],
        [Markup.button.callback(t(ctx).transfer, `tc:${s}`)],
        [Markup.button.callback('🔄 Token Swap', `sw:${s}`)],
        [Markup.button.callback(t(ctx).disconnect, `off:${s}`)],
        [Markup.button.callback(t(ctx).back, 'mw:all')],
      ]));
  } catch (e) { await screen(ctx, `⚠️ My Wallet ${wNum(s)}\n${humanError(e)}`, Markup.inlineKeyboard([[Markup.button.callback(t(ctx).back, 'mw:all')]])); }
});
bot.action(/^woff:(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const s = Number(ctx.match[1]);
  const list = offers();
  await replyClean(ctx, 'offers', `🚀 Offers for Wallet ${wNum(s)}\n━━━━━━━━━━━━━━\nRunning offers: ${list.length}`,
    Markup.inlineKeyboard(list.map(o => [Markup.button.callback(`🆕 ${o.title}`, `woffer:${s}:${o.id}`)])));
});
offerAction(/^woffer:(\d+):([\w-]+)$/, 2, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const s = Number(ctx.match[1]);
  const o = offers().find(x => x.id === ctx.match[2]);
  if (!o || o.active === false) return ctx.reply('This offer is not available.');
  if (!slots().includes(s)) return ctx.reply('Wallet is not ready yet.');
  await showOffer(ctx, o, [s]);
});
bot.action('lowbal', ctx => ctx.answerCbQuery('Balance low. Add BNB first.', { show_alert: true }));
const transferList = new Map(); // uid -> {s, list, at}
bot.action(/^tc:(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const s = Number(ctx.match[1]);
  const a = await address(s);
  const list = await walletTokens(s, a);
  transferList.set(uid(), { s, list, at: Date.now() });
  const rows = list.map((tok, i) => [Markup.button.callback(`${tok.sym}: ${nice(tok.bal, tok.dec)}`, `tcs:${s}:${i}`)]);
  rows.push([Markup.button.callback(t(ctx).back, `mw:${s}`)]);
  await replyClean(ctx, 'transfer', `🔁 Transfer Crypto\n━━━━━━━━━━━━━━\nMy Wallet ${wNum(s)}` + (list.length ? ' which token do you want to send?' : '\nNo token found in this wallet.'), Markup.inlineKeyboard(rows));
});
bot.action(/^tcs:(\d+):(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const s = Number(ctx.match[1]); const i = Number(ctx.match[2]);
  const tok = transferList.get(uid())?.list?.[i]; if (!tok) return ctx.reply('Expired. Open Transfer again.');
  transferWait.set(uid(), { from: s, sym: tok.sym, tok });
  await replyClean(ctx, 'transfer', `🔁 ${tok.sym} where do you want to send?`, Markup.inlineKeyboard([
    [Markup.button.callback('👛 Connected Wallets', `tcd:${s}:${i}`)],
    [Markup.button.callback('📬 Send to Wallet Address', `tca:${s}:${i}`)],
  ]));
});
bot.action(/^tcd:(\d+):(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const s = Number(ctx.match[1]); const i = Number(ctx.match[2]);
  const others = slots().filter(x => x !== s);
  if (!others.length) return ctx.reply('No other connected wallet.');
  await replyClean(ctx, 'transfer', '👛 Send to which wallet?', Markup.inlineKeyboard(
    others.map(x => [Markup.button.callback(`👛 My Wallet ${wNum(x)}`, `tcw:${s}:${i}:${x}`)])));
});
async function askAmount(ctx, from, sym, toAddr, toLabel) {
  const tok = transferWait.get(uid())?.tok;
  transferWait.set(uid(), { from, sym, tok, to: toAddr, toLabel, step: 'amount' });
  await replyClean(ctx, 'transfer', `🔁 Confirm address\n━━━━━━━━━━━━━━\nSend ${sym} from My Wallet ${wNum(from)} to:\n${toAddr}\n\nHow much do you want to send?`,
    Markup.inlineKeyboard([
      [Markup.button.callback('25%', 'tcp:25'), Markup.button.callback('50%', 'tcp:50')],
      [Markup.button.callback('75%', 'tcp:75'), Markup.button.callback('100%', 'tcp:100')],
      [Markup.button.callback('✏️ Custom', 'tcp:custom')],
    ]));
}
async function gasFeeBnb() {
  try { const fd = await provider.getFeeData(); const est = 21000n * (fd.gasPrice || 100000000n) * 120n / 100n; const min = ethers.parseEther('0.00005'); return est > min ? est : min; }
  catch { return ethers.parseEther('0.00005'); }
}
bot.action(/^tcp:(25|50|75|100|custom)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const w = transferWait.get(uid());
  if (!w || w.step !== 'amount') return ctx.reply('Expired. Try again.');
  if (ctx.match[1] === 'custom') return replyClean(ctx, 'transfer', `Write the ${w.sym} amount:`);
  const tok = w.tok || TOKENS.find(x => x.sym === w.sym);
  const fromAddr = await address(w.from);
  let amount = await tokenBal(fromAddr, tok) * BigInt(ctx.match[1]) / 100n;
  if (!tok.addr && ctx.match[1] === '100') { const fee = await gasFeeBnb(); amount = amount > fee ? amount - fee : 0n; }
  if (amount <= 0n) return ctx.reply('⚠️ No balance.');
  w.amount = amount.toString(); w.step = 'confirm';
  transferWait.set(uid(), w);
  return replyClean(ctx, 'transfer', `🔁 Confirm Transfer\n━━━━━━━━━━━━━━\n${ethers.formatUnits(amount, tok.dec)} ${w.sym} (${ctx.match[1]}%)\nFrom My Wallet ${wNum(w.from)}\nTo: ${w.to}`,
    Markup.inlineKeyboard([[Markup.button.callback('✅ Confirm', 'tcgo')], [Markup.button.callback('❌ Cancel', 'tccancel')]]));
});
bot.action(/^tcw:(\d+):(\d+):(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const [, s, i, d] = ctx.match;
  const tok = transferList.get(uid())?.list?.[Number(i)]; if (!tok) return ctx.reply('Expired. Open Transfer again.');
  transferWait.set(uid(), { from: Number(s), sym: tok.sym, tok });
  await askAmount(ctx, Number(s), tok.sym, await address(Number(d)), `My Wallet ${wNum(d)}`);
});
bot.action(/^tca:(\d+):(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const tok = transferList.get(uid())?.list?.[Number(ctx.match[2])]; if (!tok) return ctx.reply('Expired. Open Transfer again.');
  transferWait.set(uid(), { from: Number(ctx.match[1]), sym: tok.sym, tok, step: 'address' });
  await replyClean(ctx, 'transfer', '📬 Send the wallet address (starts with 0x, 40 characters).');
});
bot.on('text', async (ctx, next) => {
  const w = transferWait.get(uid());
  if (!w) return next();
  const text = ctx.message.text.trim();
  if (isMenuText(text)) { transferWait.delete(uid()); return next(); }
  if (w.step === 'address') {
    if (!/^0x[a-fA-F0-9]{40}$/.test(text)) return ctx.reply('⚠️ Address is not valid. Send again.');
    return askAmount(ctx, w.from, w.sym, text, text);
  }
  if (w.step === 'amount') {
    const tok = w.tok || TOKENS.find(x => x.sym === w.sym);
    const fromAddr = await address(w.from);
    let amount;
    if (text.toLowerCase() === 'all') {
      amount = await tokenBal(fromAddr, tok);
      if (!tok.addr) { const fee = await gasFeeBnb(); amount = amount > fee ? amount - fee : 0n; }
    } else {
      try { amount = ethers.parseUnits(text, tok.dec); } catch { return ctx.reply('⚠️ Amount is not valid. Write again.'); }
    }
    if (amount <= 0n) return ctx.reply('⚠️ No balance.');
    w.amount = amount.toString(); w.step = 'confirm';
    transferWait.set(uid(), w);
    return replyClean(ctx, 'transfer', `🔁 Confirm Transfer\n━━━━━━━━━━━━━━\n${ethers.formatUnits(amount, tok.dec)} ${w.sym}\nMy Wallet ${wNum(w.from)} from\n${w.toLabel}\nAddress: ${w.to}`,
      Markup.inlineKeyboard([[Markup.button.callback('✅ Confirm', 'tcgo')], [Markup.button.callback('❌ Cancel', 'tccancel')]]));
  }
  return next();
});
bot.action('tccancel', async ctx => { await ctx.answerCbQuery().catch(()=>{}); transferWait.delete(uid()); await ctx.reply('❌ Cancelled.', doneKb); });
bot.action('tcgo', async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const w = transferWait.get(uid());
  transferWait.delete(uid());
  if (!w || w.step !== 'confirm') return ctx.reply('Expired. Try again.');
  const tok = w.tok || TOKENS.find(x => x.sym === w.sym);
  const lock = key(w.from);
  if (busy.has(lock) || !slots().includes(w.from)) return ctx.reply('Work is running on this wallet, try later.');
  busy.add(lock);
  (async () => { try {
    const fromAddr = await address(w.from);
    const sendingMsg = await replyClean(ctx, 'transfer', '⏳ Sending...');
    let hash;
    if (!tok.addr) hash = await sendTx(w.from, fromAddr, w.to, BigInt(w.amount), '0x');
    else hash = await sendTx(w.from, fromAddr, tok.addr, 0n,
      new ethers.Interface(['function transfer(address to, uint256 amount) returns (bool)'])
        .encodeFunctionData('transfer', [w.to, BigInt(w.amount)]));
    await ctx.telegram.deleteMessage(ctx.chat.id, sendingMsg.message_id).catch(() => {});
    logAct(uid(), 'transfer');
    await replyClean(ctx, 'transfer', `✅ Sent!\n${ethers.formatUnits(BigInt(w.amount), tok.dec)} ${w.sym} → ${w.toLabel}\nhttps://bscscan.com/tx/${hash}`, doneKb);
  } catch (e) { await ctx.reply(`❌ Could not send.\n${humanError(e)}`); } finally { busy.delete(lock); } })().catch(e => console.error(e));
});

// ===== Token Swap: ওয়ালেটের (USDT বাদে) যেকোনো টোকেন → USDT; Relay আর PancakeSwap এর মধ্যে যেখানে বেশি USDT মেলে সেখানে =====
const USDT_TOK = TOKENS.find(x => x.sym === 'USDT');
const BNB_TOK = TOKENS[0];
const STABLES = [USDT, TOKENS.find(x => x.sym === 'USDC').addr].map(x => x.toLowerCase());
const isStable = tok => !!tok.addr && STABLES.includes(tok.addr.toLowerCase());   // ঠিকানা দিয়ে চেনা: নকল USDT ধরা পড়বে না
const PCS = { router: YIBIN_DEFAULT.router, wbnb: YIBIN_DEFAULT.wbnb };
const pcsIface = new ethers.Interface([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
  'function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)',
  'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable',
]);
const metaIface = new ethers.Interface(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
const metaCache = new Map();
async function tokenMeta(addr) {
  const k = addr.toLowerCase(); if (metaCache.has(k)) return metaCache.get(k);
  const [sym, dec] = await Promise.all([callView(addr, metaIface, 'symbol'), callView(addr, metaIface, 'decimals')]);
  const m = { sym: String(sym).replace(/[^\w.-]/g, '').slice(0, 12) || 'TOKEN', addr: ethers.getAddress(addr), dec: Number(dec) };
  metaCache.set(k, m); return m;
}
const balCache = new Map();
async function cachedBal(a) {   // BNB ব্যালেন্স ৬ সেকেন্ড ক্যাশ
  const c = balCache.get(a); if (c && Date.now() - c.at < 6000) return c.v;
  const v = await provider.getBalance(a); balCache.set(a, { v, at: Date.now() }); return v;
}
const nice = (v, d) => { const n = Number(ethers.formatUnits(v, d)); return n.toFixed(n >= 1 ? 4 : 8).replace(/\.?0+$/, '') || '0'; };
const usdFmt = n => '$' + (n >= 1 ? n.toFixed(2) : n.toFixed(4));
const swapState = new Map();   // uid -> {s, a, list, tok, amount, q, at}
const swapWait = new Map();    // uid -> {s}  (টোকেন কন্ট্রাক্ট ঠিকানার অপেক্ষা)
const swapBack = (ctx, cb) => Markup.inlineKeyboard([[Markup.button.callback(t(ctx).back, cb)]]);

// কোন টোকেনগুলো খোঁজা হবে: নিজের তালিকা + অফারের টোকেন + ইউজারের যোগ করা টোকেন + (ঐচ্ছিক) DATA/tokens.json
async function swapCandidates(u) {
  const base = TOKENS.filter(x => x.sym !== 'USDT');
  const extra = new Map();
  extra.set(YIBIN_DEFAULT.token.toLowerCase(), YIBIN_DEFAULT.token);
  for (const o of offers()) if (o.token && ethers.isAddress(o.token)) extra.set(o.token.toLowerCase(), o.token);
  for (const r of db.prepare('SELECT addr FROM user_tokens WHERE uid=?').all(String(u))) extra.set(r.addr.toLowerCase(), r.addr);
  try { for (const x of JSON.parse(fs.readFileSync(path.join(DATA, 'tokens.json'), 'utf8'))) if (ethers.isAddress(x.addr)) extra.set(x.addr.toLowerCase(), x.addr); } catch {}
  const skip = new Set([USDT.toLowerCase(), ...base.filter(b => b.addr).map(b => b.addr.toLowerCase())]);
  const metas = await Promise.all([...extra.values()].filter(a => !skip.has(a.toLowerCase())).map(a => tokenMeta(a).catch(() => null)));
  return [...base, ...metas.filter(Boolean)];
}

// ওয়ালেটে আসলে যে টোকেনই আছে সব খুঁজে আনা (মিম/আনলিস্টেডসহ) — Binance balance থেকে, ব্যালেন্স চেইনে যাচাই হয়
async function discoverTokens(s) {
  const found = new Map();
  try {
    const out = await baw(uid(), s, 'wallet', 'balance', '--binanceChainId', '56', '--hideLowValue', 'false');
    const walk = o => { if (!o || typeof o !== 'object') return;
      const addr = o.tokenAddress || o.contractAddress || o.tokenContractAddress || o.address;
      const sym = o.symbol || o.tokenSymbol;
      if (sym && addr && ethers.isAddress(addr)) found.set(addr.toLowerCase(), { sym: String(sym).replace(/[^\w.-]/g, '').slice(0, 12) || 'TOKEN', addr: ethers.getAddress(addr), dec: Number(o.decimals ?? o.tokenDecimals ?? 18) || 18, usd: Number(o.usdValue ?? o.valueUsd ?? o.usd ?? 0) || 0 });
      for (const v of Object.values(o)) walk(v); };
    walk(out);
  } catch {}
  return [...found.values()];
}
async function walletTokens(s, a) {
  const [disc, cand] = await Promise.all([discoverTokens(s), swapCandidates(uid()).catch(() => [])]);
  const map = new Map();
  for (const t of [...TOKENS, ...cand, ...disc]) { const k = t.addr ? t.addr.toLowerCase() : 'bnb'; if (!map.has(k)) map.set(k, t); else if (t.usd) map.get(k).usd = t.usd; }
  const all = [...map.values()];
  const bals = await Promise.all(all.map(x => tokenBal(a, x).catch(() => 0n)));
  const list = all.map((x, i) => ({ ...x, bal: bals[i] })).filter(x => x.bal > 0n);
  await Promise.all(list.map(async x => { if (x.addr) { const m = await tokenMeta(x.addr).catch(() => null); if (m) x.dec = m.dec; } }));
  const rank = x => x.sym === 'BNB' ? 0 : x.sym === 'USDT' ? 1 : 2;
  return list.sort((x, y) => rank(x) - rank(y) || (y.usd || 0) - (x.usd || 0) || x.sym.localeCompare(y.sym));
}
async function showSwapList(ctx, s) {
  if (!slots().includes(s)) return screen(ctx, 'This wallet no longer exists.', menu());
  const a = await address(s);
  const list = await walletTokens(s, a);
  swapState.set(uid(), { s, a, list, at: Date.now() });
  const rows = list.map((x, i) => [Markup.button.callback(`${x.sym}: ${nice(x.bal, x.dec)}`, `swt:${i}`)]);
  rows.push([Markup.button.callback('➕ Add token (contract)', `swc:${s}`)]);
  rows.push([Markup.button.callback(t(ctx).back, `mw:${s}`)]);
  await screen(ctx, `🔄 Token Swap — Wallet ${wNum(s)}\n━━━━━━━━━━━━━━\n` + (list.length
    ? 'Pick a token. USDT and USDC convert to BNB; other tokens convert to USDT, at the best price.'
    : 'No token found in this wallet.\nIf a token is missing, add its contract address.'), Markup.inlineKeyboard(rows));
}
async function swapGasReserve() {
  const fd = await provider.getFeeData().catch(() => null);
  const r = (fd?.gasPrice || 1_000_000_000n) * 600_000n, min = ethers.parseEther('0.0003');
  return r > min ? r : min;
}

// ---- দাম: PancakeSwap (V2 রাউটার)
async function pcsQuote(a, tok, amount, dst) {
  const from = tok.addr || PCS.wbnb, U = dst.addr || PCS.wbnb;
  const paths = [from, U].some(x => x.toLowerCase() === PCS.wbnb.toLowerCase()) ? [[from, U]] : [[from, U], [from, PCS.wbnb, U]];
  const res = await Promise.all(paths.map(p => callView(PCS.router, pcsIface, 'getAmountsOut', [amount, p]).then(r => ({ path: p, out: r[r.length - 1] })).catch(() => null)));
  const best = res.filter(Boolean).sort((x, y) => (y.out > x.out ? 1 : y.out < x.out ? -1 : 0))[0];
  if (!best || best.out <= 0n) return null;
  const [px, fd, allowance] = await Promise.all([bnbUsd(), provider.getFeeData().catch(() => null),
    tok.addr ? callView(tok.addr, erc20Iface, 'allowance', [a, PCS.router]).catch(() => 0n) : 0n]);
  const needApprove = !!tok.addr && allowance < amount;
  const gasBnb = Number(ethers.formatEther((fd?.gasPrice || 1_000_000_000n) * BigInt(250_000 + (needApprove ? 55_000 : 0))));
  const hops = best.path.length - 1, outUsd = Number(ethers.formatUnits(best.out, 18)) * (dst.addr ? 1 : px);
  return { venue: 'PancakeSwap', out: best.out, path: best.path, hops, gasUsd: gasBnb * px, feeUsd: outUsd * 0.0025 * hops };
}
// ---- দাম: Relay
async function relayBest(a, tok, amount, dst) {
  const q = await relayQuote(a, tok, dst, amount);
  const out = BigInt(q.details?.currencyOut?.amount || 0);
  if (out <= 0n) return null;
  let gas = 0, total = 0;
  for (const [k, f] of Object.entries(q.fees || {})) { const v = Math.abs(Number(f?.amountUsd)); if (Number.isFinite(v)) { total += v; if (k === 'gas') gas += v; } }
  return { venue: 'Relay', out, q, gasUsd: gas, feeUsd: Math.max(0, total - gas) };
}
async function bestQuote(a, tok, amount, dst = USDT_TOK) {
  const [pcs, rel] = await Promise.allSettled([pcsQuote(a, tok, amount, dst), relayBest(a, tok, amount, dst)]);
  const all = [pcs, rel].filter(r => r.status === 'fulfilled' && r.value).map(r => r.value);
  if (!all.length) {
    const m = rel.status === 'rejected' ? String(rel.reason?.message) : '';
    if (NET_ERR.test(m) || /timeout|aborted|rate limit|429|Relay error 5/i.test(m)) throw new Error('Network problem');
    if (/price impact/i.test(m)) throw rel.reason;
  }
  if (!all.length) throw new Error('No price found for this token (no liquidity route on Relay or PancakeSwap).');
  const px = dst.addr ? 1 : await bnbUsd();
  for (const o of all) o.net = Number(ethers.formatUnits(o.out, 18)) * px - o.gasUsd;   // গ্যাস বাদ দিয়ে তুলনা
  all.sort((x, y) => y.net - x.net);
  return { best: all[0], all };
}
const outOf = o => Number(ethers.formatUnits(o.out, 18));
function quoteText(tok, amount, label, q, dst) {
  const dp = dst.addr ? 4 : 6;
  const b = q.best, other = q.all.find(x => x !== b);
  return `🔄 Swap ${tok.sym} → ${dst.sym}\n━━━━━━━━━━━━━━\nAmount: ${nice(amount, tok.dec)} ${tok.sym} (${label})\n\n` +
    `✅ Best: ${b.venue} → ≈ ${outOf(b).toFixed(dp)} ${dst.sym}\n` +
    (other ? `➖ ${other.venue}: ≈ ${outOf(other).toFixed(dp)} ${dst.sym}\n` : '') +
    `\n💸 Est. fee: ${usdFmt(b.feeUsd + b.gasUsd)} (swap ${usdFmt(b.feeUsd)} + gas ${usdFmt(b.gasUsd)})\n\nPrice is checked again when you confirm.`;
}
// ---- সোয়াপ চালানো
async function pcsExecute(s, a, tok, amount, q, hashes, dst) {
  const deadline = Math.floor(Date.now() / 1000) + 180, minOut = q.out * 97n / 100n;
  if (!tok.addr) {
    hashes.push(await sendTx(s, a, PCS.router, amount, pcsIface.encodeFunctionData('swapExactETHForTokensSupportingFeeOnTransferTokens', [minOut, q.path, a, deadline])));
  } else {
    const allowance = await callView(tok.addr, erc20Iface, 'allowance', [a, PCS.router]);
    if (allowance < amount) hashes.push(await sendTx(s, a, tok.addr, 0n, erc20Iface.encodeFunctionData('approve', [PCS.router, amount])));
    hashes.push(await sendTx(s, a, PCS.router, 0n, pcsIface.encodeFunctionData(dst.addr ? 'swapExactTokensForTokensSupportingFeeOnTransferTokens' : 'swapExactTokensForETHSupportingFeeOnTransferTokens', [amount, minOut, q.path, a, deadline])));
  }
}
async function relayExecute(s, a, tok, amount, q, hashes) {
  for (const st of q.steps) {
    if (st.kind !== 'transaction') throw new Error('This route needs a signature step, which is not supported.');
    for (const it of st.items || []) {
      if (it.status === 'complete') continue;
      const d = it.data || {};
      if (d.chainId != null && Number(d.chainId) !== 56) throw new Error('Unexpected chain in quote.');
      if (d.from && d.from.toLowerCase() !== a.toLowerCase()) throw new Error('Quote is for another wallet.');
      const value = BigInt(d.value || 0);
      if (value > (tok.addr ? 0n : amount)) throw new Error('Quote asks for more BNB than the swap amount. Stopped.');
      if (!ethers.isAddress(d.to)) throw new Error('Bad quote.');
      hashes.push(await sendTx(s, a, d.to, value, d.data || '0x'));
    }
  }
}
async function txFeeBnb(hash) {
  try { const r = await provider.getTransactionReceipt(hash); return r ? r.gasUsed * (r.gasPrice ?? 0n) : 0n; } catch { return 0n; }
}

bot.action(/^sw:(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  const s = Number(ctx.match[1]);
  try { await showSwapList(ctx, s); }
  catch (e) { await screen(ctx, `⚠️ ${humanError(e)}`, swapBack(ctx, `mw:${s}`)); }
});
bot.action(/^swt:(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  const st = swapState.get(uid());
  if (!st || Date.now() - st.at > 600_000) return screen(ctx, 'Expired. Open Token Swap again.', swapBack(ctx, 'mw:all'));
  const tok = st.list[Number(ctx.match[1])]; if (!tok) return;
  st.tok = tok; st.at = Date.now();
  st.custom = false;
  if (tok.addr && !isStable(tok)) {
    try { await bestQuote(st.a, tok, tok.bal / 10n || tok.bal); }
    catch (e) { if (/no price found/i.test(e.message)) return screen(ctx, `⚠️ ${tok.sym} market is not open yet, so it cannot be swapped.\nYou can still transfer it.`, Markup.inlineKeyboard([[Markup.button.callback(t(ctx).transfer, `tc:${st.s}`)], [Markup.button.callback(t(ctx).back, `sw:${st.s}`)]])); }
  }
  await screen(ctx, `🔄 Swap ${tok.sym} → ${isStable(tok) ? 'BNB' : 'USDT'}\n━━━━━━━━━━━━━━\nBalance: ${nice(tok.bal, tok.dec)} ${tok.sym}\n\nHow much do you want to swap?`, Markup.inlineKeyboard([
    [Markup.button.callback('25%', 'swp:25'), Markup.button.callback('50%', 'swp:50')],
    [Markup.button.callback('75%', 'swp:75'), Markup.button.callback('100%', 'swp:100')],
    ...(isStable(tok) ? [[Markup.button.callback('✏️ Custom ($)', 'swp:custom')]] : []),
    [Markup.button.callback(t(ctx).back, `sw:${st.s}`)],
  ]));
});
async function previewSwap(ctx, st, amount, label) {
  const tok = st.tok, dst = isStable(tok) ? BNB_TOK : USDT_TOK;
  try {
    const q = await bestQuote(st.a, tok, amount, dst);
    Object.assign(st, { amount, label, dst, q, custom: false, at: Date.now() });
    await screen(ctx, quoteText(tok, amount, label, q, dst), Markup.inlineKeyboard([
      [Markup.button.callback(`✅ Swap on ${q.best.venue}`, 'swgo')],
      [Markup.button.callback('🔁 Re-check price', 'swre')],
      [Markup.button.callback(t(ctx).back, `sw:${st.s}`)],
    ]));
  } catch (e) { const noMkt = /no price|no liquidity|no route|INSUFFICIENT_LIQUIDITY|getAmountsOut/i.test(e.message || '');
    await screen(ctx, noMkt ? `⚠️ ${tok.sym} market is not open yet, so it cannot be swapped.\nYou can still transfer it from Transfer Crypto.` : `⚠️ ${humanError(e)}`, swapBack(ctx, `sw:${st.s}`)); }
}
const swapNow = () => { const st = swapState.get(uid()); return st?.tok && Date.now() - st.at <= 600_000 ? st : null; };
const swapExpired = ctx => screen(ctx, 'Expired. Open Token Swap again.', swapBack(ctx, 'mw:all'));
bot.action(/^swp:(25|50|75|100|custom)$/, async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  const st = swapNow(); if (!st) return swapExpired(ctx);
  const tok = st.tok;
  if (ctx.match[1] === 'custom') {
    if (!isStable(tok)) return;
    transferWait.delete(uid()); swapWait.delete(uid()); withdrawWait.delete(ctx.from.id);
    st.custom = true; st.q = null; st.at = Date.now();
    return screen(ctx, `✏️ How many dollars of ${tok.sym} do you want to convert to BNB?\nBalance: ${nice(tok.bal, tok.dec)} ${tok.sym}\n\nExample: 5 or 2.5`, swapBack(ctx, `sw:${st.s}`));
  }
  const pct = Number(ctx.match[1]);
  let amount = await tokenBal(st.a, tok) * BigInt(pct) / 100n;   // সর্বশেষ ব্যালেন্স
  if (!tok.addr && pct === 100) { const r = await swapGasReserve(); amount = amount > r ? amount - r : 0n; }
  if (amount <= 0n) return screen(ctx, '⚠️ Not enough balance (BNB gas is kept in the wallet).', swapBack(ctx, `sw:${st.s}`));
  await previewSwap(ctx, st, amount, `${pct}%`);
});
bot.action('swre', async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  const st = swapNow(); if (!st?.amount) return swapExpired(ctx);
  await previewSwap(ctx, st, st.amount, st.label);
});
bot.on('text', async (ctx, next) => {   // Custom ডলার পরিমাণ
  const st = swapState.get(uid());
  if (!st?.custom) return next();
  const text = ctx.message.text.trim();
  if (isMenuText(text) || Date.now() - st.at > 600_000) { st.custom = false; return next(); }
  const m = /^\$?\s*(\d+(?:\.\d{1,6})?)\s*\$?$/.exec(text);
  const amount = m ? ethers.parseUnits(m[1], st.tok.dec) : 0n;
  if (amount <= 0n) return ctx.reply('⚠️ Write a number, for example 5');
  const bal = await tokenBal(st.a, st.tok);
  if (amount > bal) return ctx.reply(`⚠️ You only have ${nice(bal, st.tok.dec)} ${st.tok.sym}.`);
  await previewSwap(ctx, st, amount, `$${m[1]}`);
});
bot.action('swgo', async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  const st = swapState.get(uid());
  if (!st?.q || Date.now() - st.at > 180_000) return screen(ctx, 'Price expired. Open Token Swap again.', swapBack(ctx, 'mw:all'));
  const { s, a, tok, amount, dst, q: shown } = st, lock = key(s);
  if (busy.has(lock) || !slots().includes(s)) return ctx.reply('Work is running on this wallet, try later.');
  busy.add(lock); swapState.delete(uid());
  const again = Markup.inlineKeyboard([[Markup.button.callback('🔄 Swap more', `sw:${s}`)], [Markup.button.callback(t(ctx).back, `mw:${s}`)]]);
  (async () => {
    try {
      await screen(ctx, `⏳ Swapping ${nice(amount, tok.dec)} ${tok.sym}...\n\nChecking the best price`);
      const fresh = await bestQuote(a, tok, amount, dst);
      if (outOf(fresh.best) < outOf(shown.best) * 0.97) throw new Error('Price moved more than 3%. Nothing was sent. Check the price again.');
      const before = await tokenBal(a, dst);
      const hashes = []; let used = null, lastErr;
      for (const opt of fresh.all) {   // সেরা দামে আগে; কিছু পাঠানোর আগেই ব্যর্থ হলে পরেরটা
        try {
          await screen(ctx, `⏳ Swapping ${nice(amount, tok.dec)} ${tok.sym}...\n\nRoute: ${opt.venue}\nWaiting for the Binance wallet and the chain`);
          if (opt.venue === 'Relay') await relayExecute(s, a, tok, amount, opt.q, hashes); else await pcsExecute(s, a, tok, amount, opt, hashes, dst);
          used = opt; break;
        } catch (e) { lastErr = e; if (hashes.length || /No transaction hash/i.test(e.message)) throw e; }
      }
      if (!used) throw lastErr || new Error('Swap failed.');
      const after = await tokenBal(a, dst);
      const gasBnb = (await Promise.all(hashes.map(txFeeBnb))).reduce((x, y) => x + y, 0n);
      const received = after - before + (dst.addr ? 0n : gasBnb);   // BNB পেলে গ্যাসের অংশ যোগ করে আসল প্রাপ্তি
      const px = await bnbUsd().catch(() => 0);
      const gasUsd = Number(ethers.formatEther(gasBnb)) * px;
      const recvN = Number(ethers.formatUnits(received, 18));
      const swapFee = used.venue === 'Relay' ? used.feeUsd : recvN * (dst.addr ? 1 : px) * 0.0025 * used.hops;
      const dp = dst.addr ? 4 : 6;
      const other = fresh.all.find(x => x !== used);
      const text = `✅ Swap complete\n━━━━━━━━━━━━━━\n🔀 Route: ${used.venue}${other ? ' (best price)' : ''}\n📤 Sold: ${nice(amount, tok.dec)} ${tok.sym}\n📥 Received: ${recvN.toFixed(dp)} ${dst.sym}\n` +
        `💸 Fee: ≈ ${usdFmt(swapFee + gasUsd)}\n   • Swap fee ≈ ${usdFmt(swapFee)}\n   • Network gas ${usdFmt(gasUsd)}\n` +
        (other ? `📊 ${other.venue} offered ≈ ${outOf(other).toFixed(dp)} ${dst.sym}\n` : '') + `🔗 https://bscscan.com/tx/${hashes[hashes.length - 1]}`;
      logAct(uid(), 'swap');
      await screen(ctx, text, again);
      await replyFx(ctx, `🎉 +${recvN.toFixed(dst.addr ? 2 : 6)} ${dst.sym}`).catch(() => {});
    } catch (e) {
      const bal = await cachedBal(a).catch(() => null);
      await screen(ctx, `❌ Swap stopped\n━━━━━━━━━━━━━━\n${humanError(e, bal != null ? `\nYou have ${Number(ethers.formatEther(bal)).toFixed(5)} BNB now.` : '')}`, again).catch(() => {});
    } finally { busy.delete(lock); }
  })().catch(e => console.error('swap', e.message));
});
bot.action(/^swc:(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  const s = Number(ctx.match[1]);
  swapWait.set(uid(), { s });
  const st = swapState.get(uid()); if (st) st.custom = false;
  await screen(ctx, '➕ Add token\n━━━━━━━━━━━━━━\nSend the token contract address (BNB Smart Chain, 0x + 40 characters).', swapBack(ctx, `sw:${s}`));
});
bot.on('text', async (ctx, next) => {
  const w = swapWait.get(uid());
  if (!w) return next();
  const text = ctx.message.text.trim();
  if (isMenuText(text)) { swapWait.delete(uid()); return next(); }
  if (!ethers.isAddress(text)) return ctx.reply('⚠️ Address is not valid. Send a token contract address starting with 0x.');
  try {
    await tokenMeta(text);
    db.prepare('INSERT OR IGNORE INTO user_tokens(uid, addr) VALUES(?, ?)').run(uid(), ethers.getAddress(text));
  } catch { return ctx.reply('⚠️ This is not a valid token contract on BNB Smart Chain.'); }
  swapWait.delete(uid());
  ctx.telegram.deleteMessage(ctx.chat.id, ctx.message.message_id).catch(() => {});
  await showSwapList(ctx, w.s);
});

const jobs = () => JSON.parse(fs.readFileSync('config.json', 'utf8'));

bot.action(/^use:(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const s = Number(ctx.match[1]);
  if (!slots().includes(s)) return ctx.reply('This wallet no longer exists.', menu());
  try {
    if (await sessionState(s) === false) throw new Error('No session. Disconnect and connect again.');
    const a = await address(s);
    const bal = ethers.formatEther(await provider.getBalance(a));
    await replyClean(ctx, 'wallet', `👛 Wallet ${wNum(s)}\n${a}\nBalance: ${bal} BNB`, Markup.inlineKeyboard([
      [Markup.button.callback('⚡ Auto Buy Sell', `yibin:${s}:yibin`)],
      [Markup.button.callback('🔌 Disconnect', `off:${s}`)]
    ]));
  } catch (e) {
    await ctx.reply(`⚠️ Wallet ${wNum(s)}\n${humanError(e)}`,
      Markup.inlineKeyboard([Markup.button.callback('🔌 Disconnect', `off:${s}`)]));
  }
});

bot.action(/^off:(\d+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  await disconnect(ctx, Number(ctx.match[1]));
});

bot.action(/^ask:(\d+):(\w+)(?::([\w-]+))?$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const [, s, key, offerId] = ctx.match;
  let job; try { job = jobs()[key]; } catch {}
  if (!job?.steps) return ctx.reply('This task is not available.');
  const id = Math.random().toString(36).slice(2, 10);
  pending.set(id, { s: Number(s), job, jk: key, key: offerId || key, uid: uid(), at: Date.now() });
  const list = job.steps.map(x => `• ${x.name}: ${x.to} (${x.bnb || 0} BNB)`).join('\n');
  await ctx.reply(`Wallet ${wNum(s)}: ${job.title}\n${list}\n\nDo it?`,
    Markup.inlineKeyboard([Markup.button.callback('✅ Yes', `go:${id}`)]));
});

async function fill(arg, wallet) {
  if (arg === '{wallet}') return wallet;
  const m = /^\{balance:(0x[a-fA-F0-9]{40})\}$/.exec(arg);
  if (!m) return arg;
  const token = new ethers.Contract(m[1], ['function balanceOf(address) view returns (uint256)'], provider);
  const b = await token.balanceOf(wallet);
  if (b === 0n) throw new Error('Token balance is zero');
  return b;
}

async function step(s, from, x) {
  const value = ethers.parseEther(x.bnb || '0');
  if (value > ethers.parseEther(MAX_BNB)) throw new Error('Above MAX_BNB limit');
  const args = await Promise.all(x.args.map(a => fill(a, from)));
  const data = new ethers.Interface([`function ${x.fn}`])
    .encodeFunctionData(x.fn.split('(')[0], args);
  const pre = await baw(uid(), s, 'contract-call', 'preview', '--binanceChainId', '56',
    '--from', from, '--to', x.to, '--value', value.toString(), '--inputData', data);
  const requestId = find(pre, 'requestId');
  if (!requestId) throw new Error('Preview failed');
  // execute কখনো নিজে from রিট্রাই হবে না (ডাবল খরচ ঠেকাতে)
  const res = await baw(uid(), s, 'contract-call', 'execute', '--requestId', String(requestId));
  const hash = find(res, 'txHash') ?? find(res, 'hash');
  if (!hash) throw new Error(`No transaction hash, check in the app: ${JSON.stringify(res).slice(0, 300)}`);
  const rc = await provider.waitForTransaction(hash, 1, 180_000);
  if (rc?.status !== 1) throw new Error(`Transaction failed: ${hash}`);
  return hash;
}

bot.action(/^go:(\w+)$/, async ctx => {
  await ctx.answerCbQuery().catch(()=>{});
  const p = pending.get(ctx.match[1]);
  pending.delete(ctx.match[1]);
  if (!p || p.uid !== uid() || Date.now() - p.at > 120_000) return ctx.reply('Button expired.');
  if (!slots().includes(p.s)) return ctx.reply('Wallet is not ready yet.');
  try { if (isDone(uid(), await address(p.s), p.key || 'job')) return ctx.reply('✅ Done. This wallet already finished this offer.'); } catch {}
  if (busy.has(key(p.s))) return ctx.reply('Wallet is not ready yet.');
  busy.add(key(p.s));
  let stepsDone = 0;
  (async () => {
    const from = await address(p.s);
    for (const x of p.job.steps) {
      await ctx.reply(`⏳ Wallet ${wNum(p.s)}: ${x.name}...`);
      const hash = await step(p.s, from, x);
      stepsDone++;
      await ctx.reply(`✅ ${x.name} done\nhttps://bscscan.com/tx/${hash}`);
    }
    logAct(p.uid || uid(), 'task');
    const u = creditBonusOnce(p.uid || uid(), from, p.key || 'job');
    await ctx.reply(`🎉 Wallet ${wNum(p.s)}: ${p.job.title} finished\n🎁 Bonus balance: $${u.bonusUsd.toFixed(2)}`, menu());
  })()
    .catch(e => ctx.reply(`❌ Wallet ${wNum(p.s)} stopped.\n${humanError(e)}`, Markup.inlineKeyboard([
      ...(stepsDone === 0 && !/no transaction hash|timed? ?out/i.test(String(e?.message)) ? [[Markup.button.callback('🔄 Try again', `ask:${p.s}:${p.jk}:${p.key}`)]] : []),   // টাকা পাঠানো হয়ে থাকতে পারে এমন এররে রিট্রাই দেওয়া হয় না
      [Markup.button.callback('⬅️ Offers', 'offers:all')]])))
    .finally(() => busy.delete(key(p.s)));
});

const offerAdmin = installOfferAdmin({ bot, Markup, provider, OWNER_ID, DATA, humanError, BONUS_USD, OWNER_REFERRER, getAdminWallet, setAdminWallet, readAdmin, writeAdmin, db,
  saleIface, YIBIN_DEFAULT, BUFFER_USD, sanitize, isMenuText,
  ownerWallet: async () => { const l = als.run(String(OWNER_ID), () => slots()); return l.length ? als.run(String(OWNER_ID), () => address(l[0])) : null; } });
bot.catch(e => console.error(e));
// যাচাই হয়নি এমন ফোল্ডার: connected হলে ওয়ালেট, না হলে সরিয়ে রাখা হয় (মোছা হয় না)
async function verifySlots() {
  const udir = path.join(DATA, 'users');
  const users = [OWNER_ID, ...(fs.existsSync(udir) ? fs.readdirSync(udir).filter(x => /^\d+$/.test(x) && x !== OWNER_ID) : [])];
  const todo = users.flatMap(u => slotsOf(u).map(s => [String(u), s]));
  const inUse = (u, s) => connecting.has(u + ':' + s) || busy.has(u + ':' + s) || qrCache.get(u)?.slot === s || pendingQr.get(u)?.slot === s;
  await pool(todo, 3, async ([u, s]) => {
    if (inUse(u, s) || isReal(u, s)) return;
    let ok = false;
    try { ok = await als.run(u, () => connected(s)); }
    catch (e) { if (NET_ERR.test(e.message) || /tim(ed )?out/i.test(e.message)) return; }
    const dir = path.join(userDir(u), `w${s}`);
    if (inUse(u, s) || !fs.existsSync(dir)) return;
    if (ok) { markReal(u, s); await als.run(u, () => loadName(s)); }
    else { fs.renameSync(dir, path.join(userDir(u), `dead-w${s}-${Date.now()}`)); names.delete(u + ':' + s); delete addrDisk[u + ':' + s]; addrCache.delete(u + ':' + s); }
  });
  for (const u of users) als.run(String(u), () => compactSlots());
}
const checkSlots = () => verifySlots().catch(e => console.error('verifySlots', e.message));
checkSlots(); setInterval(checkSlots, 60_000).unref?.();

// মেসেজ বক্সের বাম পাশের মেনু বাটন (কমান্ড লিস্ট)
bot.on('web_app_data', async ctx => { const d = ctx.message.web_app_data.data; if (d === 'offer') return showOffers(ctx); if (d === 'wallets' || d === 'connect') return ctx.reply(t(ctx).pickWallet, menu()); if (d === 'withdraw') return ctx.reply('💰 Open Balance below to withdraw.', sideKeys); });
bot.command('stats', async ctx => {
  if (String(ctx.from.id) !== String(OWNER_ID)) return;
  flushMsgs();   // মেমরির জমা ডেটা আগে ডাটাবেসে, যাতে সংখ্যা সবসময় হালনাগাদ
  const q = (sql, ...a) => db.prepare(sql).get(...a);
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const now = Date.now(), d24 = now - 24 * 3600_000;
  let dirs = 0; try { dirs = fs.readdirSync(path.join(DATA, 'users')).filter(x => /^\d+$/.test(x)).length; } catch {}
  const totalUsers = q('SELECT COUNT(*) n FROM user_seen').n;
  const newU = q('SELECT COUNT(*) n FROM user_seen WHERE first_at > ?', d24).n;
  const act24 = q('SELECT COUNT(*) n FROM user_seen WHERE last_at > ?', d24).n;
  const online = q('SELECT COUNT(*) n FROM user_seen WHERE last_at > ?', now - 15 * 60_000).n;
  const led = q('SELECT COUNT(*) n, COALESCE(SUM(bonus),0) total FROM ledger');
  const pend = q("SELECT COUNT(*) n, COALESCE(SUM(amount),0) total FROM withdraws WHERE status='pending'");
  const paid = q("SELECT COUNT(*) n, COALESCE(SUM(amount),0) total FROM withdraws WHERE status='approved'");
  const wd24 = q('SELECT COUNT(*) n, COALESCE(SUM(amount),0) total FROM withdraws WHERE at > ?', d24);
  const kinds = Object.fromEntries(db.prepare('SELECT kind, COUNT(*) c FROM activity_log WHERE at > ? GROUP BY kind').all(d24).map(r => [r.kind, r.c]));
  const kindsToday = Object.fromEntries(db.prepare('SELECT kind, COUNT(*) c FROM activity_log WHERE at >= ? GROUP BY kind').all(t0.getTime()).map(r => [r.kind, r.c]));
  const doers = q("SELECT COUNT(DISTINCT uid) n FROM activity_log WHERE at > ?", d24).n;
  const bonus24 = db.prepare('SELECT offer_id, COUNT(*) c FROM done_log WHERE at > ? GROUP BY offer_id ORDER BY c DESC').all(d24);
  const bonusUsd = bonus24.reduce((s, r) => s + r.c * bonusFor(r.offer_id), 0);
  const live = offers().filter(o => o.active !== false).length, paused = offers().filter(o => o.autoPaused).length;
  const watchers = q('SELECT COUNT(*) n FROM offer_watch').n, muted = q('SELECT COUNT(*) n FROM notif_off').n;
  const k = (o, n) => o[n] || 0;
  await ctx.reply(`📊 Stats (last 24h)
━━━━━━━━━━━━━━
👥 Users seen: ${totalUsers} · With wallets: ${dirs + 1}
🆕 New users (24h): ${newU}
🟢 Active (24h): ${act24} · Now (15 min): ${online}
━━━━━━━━━━━━━━
⚙️ Work (today / 24h)
• Tasks done: ${k(kindsToday, 'task')} / ${k(kinds, 'task')}
• Swaps: ${k(kindsToday, 'swap')} / ${k(kinds, 'swap')}
• Sells: ${k(kindsToday, 'sell')} / ${k(kinds, 'sell')}
• Transfers: ${k(kindsToday, 'transfer')} / ${k(kinds, 'transfer')}
• Users who worked (24h): ${doers}
━━━━━━━━━━━━━━
🎁 Bonus given (24h): $${bonusUsd.toFixed(2)} · Users with balance: ${led.n} · Owed: $${Number(led.total).toFixed(2)}
📤 Withdraw 24h: ${wd24.n} ($${Number(wd24.total).toFixed(2)}) · Pending: ${pend.n} ($${Number(pend.total).toFixed(2)}) · Approved total: ${paid.n} ($${Number(paid.total).toFixed(2)})
🚀 Offers: ${live} live${paused ? `, ${paused} auto-paused` : ''}
🔔 Waiting for reopen: ${watchers} · Alerts off: ${muted}` + (bonus24.length ? `\n\n🏆 Last 24h by offer\n${bonus24.slice(0, 6).map(r => `• ${r.offer_id}: ${r.c}`).join('\n')}` : '') + '\n\nℹ️ New counters (users/work) start from this update.');
});
bot.command('diag', async ctx => {
  if (String(ctx.from.id) !== OWNER_ID) return;
  const L = [];
  L.push('baw: ' + (fs.existsSync(BAW) ? 'found' : 'MISSING (npm install)'));
  L.push('proxy: ' + (process.env.https_proxy || process.env.HTTPS_PROXY ? 'set' : 'not set'));
  for (const [n, u] of [['Binance API', 'https://api.binance.com/api/v3/ping'], ['Relay', RELAY + '/chains']]) {
    try { const r = await fetch(u, { signal: AbortSignal.timeout(8000) }); L.push(`${n}: HTTP ${r.status}`); } catch (e) { L.push(`${n}: FAIL ${e.cause?.code || e.message}`); }
  }
  try { L.push('RPC block: ' + await provider.getBlockNumber()); } catch (e) { L.push('RPC: FAIL ' + e.message.slice(0, 80)); }
  try { const r = await run(BAW, ['--version'], { timeout: 15000 }); L.push('baw ' + String(r.stdout).trim().slice(0, 40)); } catch (e) { L.push('baw run: FAIL ' + String(e.message).slice(0, 80)); }
  L.push('WEBAPP_URL: ' + (process.env.WEBAPP_URL || 'NOT SET'));
  await ctx.reply(L.join('\n'));
});
bot.command('menu', ctx => ctx.reply('🚀 Tap Offers to see what is live.', sideKeys));
bot.command('wallet', ctx => ctx.reply(t(ctx).pickWallet, menu()));
bot.command('offer', showOffers);
bot.command('help', ctx => ctx.reply('Commands:\n/start - Start the bot\n/wallet - My wallet\n/offer - See offers\n/help - Help\n\nAdmins:\n@Mamun_21k / Admin\n@VondoGuru / Admin'));
await bot.telegram.setMyCommands([
  { command: 'start', description: 'Start the bot' },
  { command: 'wallet', description: 'My wallet' },
  { command: 'offer', description: 'See offers' },
  { command: 'help', description: 'Help' },
  { command: 'menu', description: 'Show menu buttons' },
]).catch(e => console.error('setMyCommands', e.message));
await bot.telegram.setMyCommands([   // এই বাড়তি কমান্ডগুলো শুধু মালিকের চ্যাটে দেখা যায়
  { command: 'start', description: 'Start the bot' },
  { command: 'wallet', description: 'My wallet' },
  { command: 'offer', description: 'See offers' },
  { command: 'addoffer', description: '➕ Add new offer (admin)' },
  { command: 'offers_admin', description: '⚙️ Manage offers (admin)' },
  { command: 'help', description: 'Help' },
  { command: 'menu', description: 'Show menu buttons' },
], { scope: { type: 'chat', chat_id: Number(OWNER_ID) } }).catch(e => console.error('owner commands', e.message));
if (process.env.WEBAPP_URL) await bot.telegram.setChatMenuButton({ menuButton: { type: 'web_app', text: 'Open App', web_app: { url: process.env.WEBAPP_URL.replace(/\/+$/, '') + '/app' } } }).catch(e => console.error('menu button', e.message));
else console.warn('WEBAPP_URL not set: Mini App button not installed');

// Keep-alive + সেশন চেক (একটাই লুপ, একসাথে ৩টা): সেশন গরম রাখে, শেষ হলে মালিককে জানায়, কখনো সাইন-আউট করে না
setInterval(async () => {
  try {
    const users = [OWNER_ID];
    const udir = path.join(DATA, 'users');
    if (fs.existsSync(udir)) users.push(...fs.readdirSync(udir));
    for (const u of users) {
      await als.run(String(u), async () => {
        await pool(slots().filter(s => !busy.has(u + ':' + s)), 3, async s => {
          try {
            const ok = await connected(s);
            sessCache.set(u + ':' + s, { ok, at: Date.now() });
            if (!ok && online.get(u + ':' + s) !== false) await bot.telegram.sendMessage(u, `⚠️ Wallet ${wNum(s)} session has ended. Please connect again.`).catch(() => {});
            online.set(u + ':' + s, ok);
          } catch {}
        });
      });
    }
  } catch {}
}, 10 * 60 * 1000);
// ===== Mini App: নিজের সার্ভার থেকেই চলে (Cloudflare সিঙ্ক লাগে না) =====
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
const WEBAPP_URL = (process.env.WEBAPP_URL || '').replace(/\/+$/, '');
const RELAY = 'https://api.relay.link';
const NATIVE0 = '0x0000000000000000000000000000000000000000';
const apiConn = new Map();   // uid -> {gen, slot, status, qr, url, code, error}
const apiJobs = new Map();   // jobId -> {u, status, hash, text, error}
const nameTried = new Map();
const fmt = (v, d = 18) => Number(ethers.formatUnits(v, d));
const sleep = ms => new Promise(r => setTimeout(r, ms));

function tgUser(req) {
  const p = new URLSearchParams(req.headers['x-init-data'] || '');
  const hash = p.get('hash'); p.delete('hash');
  const check = [...p.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => k + '=' + v).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(check).digest('hex');
  if (!hash || hash.length !== calc.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) throw new Error('auth');
  if (Date.now() / 1000 - Number(p.get('auth_date') || 0) > 86400) throw new Error('auth');
  const user = JSON.parse(p.get('user') || '{}');
  if (!user.id) throw new Error('auth');
  return user;
}
const readBody = req => new Promise((ok, no) => {
  let b = '';
  req.on('data', c => { b += c; if (b.length > 1e5) { no(new Error('too big')); req.destroy(); } });
  req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch { no(new Error('bad json')); } });
  req.on('error', no);
});
const sendJson = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
// বট চ্যাটে প্রগ্রেস পাঠানোর জন্য নকল ctx (মিন্ট ইঞ্জিন একই থাকে)
function mkCtx(u) {
  const chatId = Number(u);
  const reply = async (text, extra) => {
    if (!/Sell Tx:/.test(String(text))) return { message_id: 0 };
    const m = await bot.telegram.sendMessage(chatId, '✅ Sell done\nSell Tx: '+(String(text).match(/https:\/\/bscscan\.com\/tx\/[0-9a-fA-Fx]+/)||[''])[0]); markTx(chatId, m.message_id); return m;
  };
  return { chat: { id: chatId }, from: { id: chatId }, telegram: { editMessageText: async()=>{}, sendMessage: bot.telegram.sendMessage.bind(bot.telegram) }, reply };
}
async function pickWallet(b) {
  const s = Number(b.slot);
  if (!b.address || !slots().includes(s)) throw new Error('Wallet list changed. Refresh and try again.');
  const a = await address(s);
  if (a.toLowerCase() !== String(b.address).toLowerCase()) throw new Error('Wallet list changed. Refresh and try again.');
  return { s, a };
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}
function startJob(lockKey, fn) {
  const id = crypto.randomBytes(6).toString('hex');
  const j = { u: uid(), status: 'running' }; apiJobs.set(id, j);
  fn().then(r => Object.assign(j, { status: 'done' }, r || {}))
    .catch(e => Object.assign(j, { status: 'error', error: humanError(e) }))
    .finally(() => { busy.delete(lockKey); setTimeout(() => apiJobs.delete(id), 600_000).unref?.(); });
  return id;
}

async function apiState() {
  const u = uid(), list = slots();
  await Promise.all(list.map(async s => { const k = key(s);
    if (!names.has(k) && Date.now() - (nameTried.get(k) || 0) > 300_000) { nameTried.set(k, Date.now()); await loadName(s); } }));
  const wallets = await Promise.all(list.map(async (s, i) => {
    const w = { slot: s, n: i + 1, name: names.get(key(s)) || null, busy: busy.has(key(s)) };
    try { w.address = await address(s); w.bnb = fmt(await provider.getBalance(w.address)); } catch (e) { w.error = humanError(e).replace(/\n/g, ' ').slice(0, 120); }
    return w;
  }));
  const led = ledgerOf(u);
  return { admin: String(u)===String(OWNER_ID),
    balance: led.bonusUsd, worked: led.walletsWorked, minWithdraw: 0.1, wallets,
    offers: offers().filter(o => !o.closed).map(o => ({ id: o.id, title: o.title, bonus: bonusFor(o.id), paused: !!o.paused || o.active === false, detail: o.detail || null, bonusPct: o.bonusPct || null })),
    history: db.prepare('SELECT id, amount, status FROM withdraws WHERE uid=? ORDER BY id DESC LIMIT 10').all(u),
  };
}

// ---- Connect (QR) ----
async function apiConnect() {
  const u = uid(), prev = apiConn.get(u);
  const wait = QR_WAIT_MS - (Date.now() - (connectCooldown.get(Number(u)) || 0));
  if (wait > 0) throw new Error(`Please wait ${Math.ceil(wait / 1000)} seconds for a new QR.`);
  connectCooldown.set(Number(u), Date.now());
  if (prev?.status === 'pending' || prev?.status === 'starting') {
    prev.gen = -1;
    fs.rmSync(path.join(userDir(u), `w${prev.slot}`), { recursive: true, force: true });
    busy.delete(u + ':' + prev.slot); connecting.delete(u + ':' + prev.slot);
  }
  const s = nextSlot(u);
  const k = u + ':' + s, dir = path.join(userDir(u), `w${s}`), gen = ++qrGenCounter;
  fs.mkdirSync(dir, { recursive: true }); busy.add(k); connecting.add(k);
  const st = { gen, slot: s, status: 'starting' }; apiConn.set(u, st);
  const clean = () => { busy.delete(k); connecting.delete(k); };
  let r;
  try {
    r = await baw(u, s, 'auth', 'signin');
    st.url = find(r, 'urlForWeb'); st.code = find(r, 'pairingCode'); st.qrCodeId = find(r, 'qrCodeId');
    st.qr = await QRCode.toDataURL(st.url, { width: 480, margin: 1 });
    st.status = 'pending';
  } catch (e) {
    clean(); fs.rmSync(dir, { recursive: true, force: true }); st.status = 'failed'; st.error = netHint(e.message); connectCooldown.delete(Number(u));
    throw new Error(st.error);
  }
  st.verify = code => baw(u, s, 'auth', 'verify', '--qrCodeId', st.qrCodeId, ...(code ? ['--code', code] : []))
    .then(async () => {
      if (st.gen !== gen) return;
      if (!await als.run(u, () => connected(s))) throw new Error('Connection failed');
      markReal(u, s); addrCache.delete(k); delete addrDisk[k]; online.set(k, true); await als.run(u, () => loadName(s));
      st.status = 'ok';
    })
    .catch(e => { if (st.gen === gen) { fs.rmSync(dir, { recursive: true, force: true }); st.status = 'failed'; st.error = netHint(e.message); } })
    .finally(() => { if (st.gen === gen || st.status === 'ok') clean(); setTimeout(() => { if (apiConn.get(u) === st) apiConn.delete(u); }, 600_000).unref?.(); });
  st.verify();
  return { qr: st.qr, url: st.url, code: st.code };
}

async function apiConnectCode(b){const st=apiConn.get(uid());if(!st||!st.verify)throw new Error('Tap Connect Wallet first.');
 const code=String(b.code||'').trim().toUpperCase();if(code.length<4)throw new Error('Enter the code from Binance app.');
 st.status='pending';st.verify(code);return{status:'pending'};}
// ---- Disconnect ----
async function apiDisconnect(b) {
  const { s } = await pickWallet(b);
  const k = key(s);
  if (busy.has(k)) throw new Error('Work is running on this wallet. Try later.');
  busy.add(k);
  try {
    try { await baw(uid(), s, 'auth', 'signout'); }
    catch (e) {
      const alive = await connected(s).catch(() => false);
      if (alive && !b.force) throw new Error('Could not sign out: ' + humanError(e).replace(/\n/g, ' ').slice(0, 160));
    }
    fs.rmSync(path.join(userDir(uid()), `w${s}`), { recursive: true, force: true });
    online.delete(k); names.delete(k); addrCache.delete(k);
  } finally { busy.delete(k); }
  slots();  // ফাঁকা ঘর বন্ধ: পরের ওয়ালেটগুলো এক ঘর করে এগিয়ে আসে
  return { ok: true };
}

// ---- Transfer ----
function tokOf(sym) { const t = TOKENS.find(x => x.sym === sym); if (!t) throw new Error('Unknown token'); return t; }
async function resolveAmount(tok, a, b) {
  const bal = await tokenBal(a, tok);
  let amount;
  if (b.max) { amount = bal; if (!tok.addr) { const fee = await gasFeeBnb(); amount = amount > fee ? amount - fee : 0n; } }
  else { try { amount = ethers.parseUnits(String(b.amount || ''), tok.dec); } catch { throw new Error('Amount is not valid.'); } }
  if (amount <= 0n) throw new Error('No balance.');
  if (amount > bal) throw new Error('Amount is more than the wallet balance.');
  return amount;
}
async function apiTransfer(b) {
  const { s, a } = await pickWallet(b);
  const tok = tokOf(b.sym);
  if (!ethers.isAddress(b.to)) throw new Error('Destination address is not valid.');
  if (b.to.toLowerCase() === a.toLowerCase()) throw new Error('Destination is the same wallet.');
  const amount = await resolveAmount(tok, a, b);
  const k = key(s); if (busy.has(k)) throw new Error('Work is running on this wallet. Try later.');
  busy.add(k);
  const job = startJob(k, async () => {
    const hash = tok.addr
      ? await sendTx(s, a, tok.addr, 0n, new ethers.Interface(['function transfer(address to, uint256 amount) returns (bool)']).encodeFunctionData('transfer', [b.to, amount]))
      : await sendTx(s, a, b.to, amount, '0x');
    return { hash, text: `${ethers.formatUnits(amount, tok.dec)} ${tok.sym} sent` };
  });
  return { job };
}

// ---- Swap (Relay, BNB Chain) ----
async function relayQuote(user, from, to, amount) {
  const r = await fetch(RELAY + '/quote/v2', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(20_000),
    body: JSON.stringify({ user, recipient: user, originChainId: 56, destinationChainId: 56, originCurrency: from.addr || NATIVE0,
      destinationCurrency: to.addr || NATIVE0, amount: amount.toString(), tradeType: 'EXACT_INPUT' }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !Array.isArray(j.steps)) throw new Error(String(j.message || j.error || `Relay error ${r.status}`).slice(0, 200));
  const imp = Math.abs(Number(j.details?.totalImpact?.percent));
  if (Number.isFinite(imp) && imp > 5) throw new Error(`Price impact too high (${imp.toFixed(1)}%). Try a smaller amount.`);
  return j;
}
async function swapPrep(b) {
  const { s, a } = await pickWallet(b);
  const from = tokOf(b.from), to = tokOf(b.to);
  if (from.sym === to.sym) throw new Error('Pick two different tokens.');
  const amount = await resolveAmount(from, a, b);
  return { s, a, from, to, amount };
}
async function apiSwapQuote(b) {
  const { a, from, to, amount } = await swapPrep(b);
  const q = await relayQuote(a, from, to, amount);
  const out = q.details?.currencyOut;
  return { from: from.sym, to: to.sym, inAmt: ethers.formatUnits(amount, from.dec),
    outAmt: out?.amountFormatted || (out?.amount ? ethers.formatUnits(out.amount, to.dec) : '?'),
    fee: q.fees?.relayer?.amountUsd ? Number(q.fees.relayer.amountUsd).toFixed(2) : '' };
}
async function apiSwap(b) {
  const { s, a, from, to, amount } = await swapPrep(b);
  const k = key(s); if (busy.has(k)) throw new Error('Work is running on this wallet. Try later.');
  const q = await relayQuote(a, from, to, amount);
  busy.add(k);
  const job = startJob(k, async () => {
    let hash;
    for (const st of q.steps) {
      if (st.kind !== 'transaction') throw new Error('This swap needs a signature step, which is not supported.');
      for (const it of st.items || []) {
        if (it.status === 'complete') continue;
        const d = it.data || {};
        if (d.chainId != null && Number(d.chainId) !== 56) throw new Error('Unexpected chain in quote.');
        if (d.from && d.from.toLowerCase() !== a.toLowerCase()) throw new Error('Quote is for another wallet.');
        const value = BigInt(d.value || 0);
        if (value > (from.addr ? 0n : amount)) throw new Error('Quote asks for more BNB than the swap amount. Stopped.');
        if (!ethers.isAddress(d.to)) throw new Error('Bad quote.');
        hash = await sendTx(s, a, d.to, value, d.data || '0x');
      }
    }
    return { hash, text: `Swapped ${ethers.formatUnits(amount, from.dec)} ${from.sym} → ${to.sym}` };
  });
  return { job };
}

// ---- Offers ----
async function walletOfferInfo(o, s) {
  const a = await withTimeout(address(s), 15000);
  const bnb = fmt(await provider.getBalance(a));
  if (o.job !== 'yibin') {
    const need = ethers.parseEther(o.costBnb || '0');
    if (isDone(uid(), a, o.id)) return { eligible: false, why: 'Already done', bnb };
    if (ethers.parseEther(String(bnb)) < need) return { eligible: true, why: `Add ${o.costBnb} BNB`, bnb };
    return { eligible: true, canMint: true, bnb };
  }
  const [e, tokens] = await Promise.all([eligibility(a, o.id), withTimeout(callView(YIBIN.token, erc20Iface, 'balanceOf', [a]))]);
  const r = { eligible: e.ok, minted: e.minted, unsold: tokens > 0n, bnb, profit: Math.round((o.profitUsd||0)*0.7*100)/100, bonus: bonusFor(o.id) };
  if (!e.ok) { r.why = e.why; return r; }
  const [{ need }, bal] = await withTimeout(Promise.all([mintNeed(a), provider.getBalance(a)]));
  r.needBnb = Number(ethers.formatEther(need)); if (bal < need) { r.shortBnb = Number(ethers.formatEther(need - bal)); r.why = `Add ${r.shortBnb.toFixed(6)} BNB`; return r; }
  r.canMint = true; r.why = `${e.left} share(s) left`; try{const cfg=await getCfg();r.pool=cfg.pool_bnb??cfg.reward_pool??cfg.pool??null;r.profit=await liveProfit(o);}catch{}
  return r;
}
const activeOffer = id => { const o = offers().find(x => x.id === id && x.active !== false); if (!o) throw new Error('This offer is not available.'); return o; };
async function apiOfferCheck(b) {
  const o = activeOffer(b.offerId), u = uid();
  const list = slots();
  const rows = await pool(list, 4, async (s, i) => {
    const base = { slot: s, n: i + 1, name: names.get(key(s)) || null };
    try { base.address = await address(s); return { ...base, ...await withOffer(o.id, () => als.run(u, () => walletOfferInfo(o, s))) }; }
    catch (e) { return { ...base, eligible: false, why: humanError(e).replace(/\n/g, ' ').slice(0, 100) }; }
  });
  return { rows };
}
function queueMint(o, s, a) {
  const u = uid(), k = key(s);
  if (busy.has(k)) throw new Error('This wallet is busy.');
  if (isDone(u, a, o.id)) throw new Error('This wallet already finished this offer.');
  busy.add(k); bonusSnap.set(String(u)+'|'+a.toLowerCase()+'|'+o.id, bonusFor(o.id));
  if (o.job === 'yibin') { const id=crypto.randomBytes(6).toString('hex'); apiJobs.set(id,{u,status:'running',pct:5,bought:0,total:10}); const ctx=mkCtx(u); ctx.__job=id; mintQueue.push({ ctx, s, uid: u, offerId: o.id, jobId:id }); pumpQueue(); return id; }
  const ctx = mkCtx(u);
  (async () => {
    try {
      const job = jobs()[o.job]; if (!job?.steps) throw new Error('Task is not available.');
      for (const x of job.steps) { await ctx.reply(`⏳ Wallet ${wNum(s)}: ${x.name}...`); const hash = await step(s, a, x); await ctx.reply(`✅ ${x.name} done\nhttps://bscscan.com/tx/${hash}`); }
      logAct(u, 'task');
      const led = creditBonusOnce(u, a, o.id);
      await ctx.reply(`🎉 Wallet ${wNum(s)}: ${job.title} finished\n🎁 Bonus balance: $${led.bonusUsd.toFixed(2)}`);
    } catch (e) { await ctx.reply(`❌ Wallet ${wNum(s)} stopped.\n${humanError(e)}`).catch(() => {}); }
    finally { busy.delete(k); }
  })();
}
async function apiMint(b) {
  const o = activeOffer(b.offerId), { s, a } = await pickWallet(b);
  const info = await withOffer(o.id, () => walletOfferInfo(o, s));
  if (!info.canMint) throw new Error(info.why || 'Not eligible');
  return { queued: true, job: queueMint(o, s, a) };
}
async function apiMintAll(b) {
  const o = activeOffer(b.offerId), u = uid();
  const rows = (await apiOfferCheck(b)).rows.filter(r => r.canMint);
  let started = 0;
  for (const r of rows) { try { queueMint(o, r.slot, r.address); started++; } catch {} }
  if (!started) throw new Error('No eligible wallet with enough balance.');
  return { started };
}
async function apiSell(b) {
  const o = activeOffer(b.offerId), { s, a } = await pickWallet(b);
  const k = key(s), u = uid(); if (busy.has(k)) throw new Error('This wallet is busy.');
  busy.add(k); const ctx = mkCtx(u);
  withOffer(o.id, async () => {
    try { const hash = await sellTokens(ctx, s, a); await ctx.reply(`✅ Sold!\nSell Tx: https://bscscan.com/tx/${hash}`); logAct(u, 'sell'); await awardBonus(ctx, u, a, o.id); }
    catch (e) { await ctx.reply(`❌ Sell failed.\n${humanError(e)}`).catch(() => {}); }
    finally { busy.delete(k); }
  });
  return { started: true };
}

// ---- Withdraw ----
async function apiWithdraw(b) {
  const addr = String(b.address || '').trim(), u = uid();
  if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) throw new Error('Address is not valid (0x + 40 characters).');
  const led = ledgerOf(u);
  if (led.bonusUsd < 0.10) throw new Error(`Minimum withdraw is $0.10. Your balance: $${led.bonusUsd.toFixed(2)}`);
  const amount = led.bonusUsd;
  if (wdPending(u)) throw new Error('A withdrawal is already pending approval.');
  if (wdToday(u)>=2) throw new Error('Maximum 2 withdrawals per day. Try again tomorrow.');
  const ins = db.prepare('INSERT INTO withdraws(uid, addr, amount, at) VALUES(?, ?, ?, ?)').run(u, addr, amount, Date.now());
  scheduleBackup();
  const id = Number(ins.lastInsertRowid);
  notifyOwnerWd(id, u, amount, addr)
    .catch(e => console.error('owner notify failed (use /pending):', e.message));
  return { id, amount };
}

// ---- Session check ----
async function apiCheck() {
  const list = slots().filter(s => !busy.has(key(s)));
  await pool(list, 4, async s => {
    let ok = false; try { ok = await connected(s); } catch (e) { if (NET_ERR.test(e.message)) return; }
    if (!ok) fs.rmSync(path.join(userDir(uid()), `w${s}`), { recursive: true, force: true });
  });
  slots(); return { ok: true };
}


async function apiTokens(b){const {s,a}=await pickWallet(b);const list=await walletTokens(s,a);
 return {tokens:list.map(x=>({sym:x.sym,addr:x.addr||null,dec:x.dec,bal:nice(x.bal,x.dec),usd:x.usd||0}))};}
async function findTok(b){const {s,a}=await pickWallet(b);const list=await walletTokens(s,a);
 const tok=list.find(x=>(x.addr||'bnb').toLowerCase()===String(b.addr||'bnb').toLowerCase());
 if(!tok)throw new Error('This token is not in this wallet anymore. Refresh and try again.');return{s,a,tok};}
async function apiSwapBest(b){const {s,a,tok}=await findTok(b);const dst=isStable(tok)?BNB_TOK:USDT_TOK;
 let amount=tok.bal*BigInt(Math.min(100,Math.max(1,Number(b.pct)||100)))/100n;
 if(!tok.addr&&Number(b.pct)>=100){const r=await swapGasReserve();amount=amount>r?amount-r:0n;}
 if(amount<=0n)throw new Error('Balance is too low. A little BNB is kept for network fee.');
 let q;try{q=await bestQuote(a,tok,amount,dst);}
 catch(e){if(/no price|no liquidity|no route/i.test(e.message))throw new Error(tok.sym+' market is not open yet, so it cannot be swapped now. You can still transfer it.');throw e;}
 if(b.quoteOnly)return{venue:q.best.venue,out:outOf(q.best),dst:dst.sym,fee:q.best.feeUsd+q.best.gasUsd,amount:nice(amount,tok.dec),sym:tok.sym};
 const k=key(s);if(busy.has(k))throw new Error('Work is running on this wallet. Try later.');busy.add(k);
 const job=startJob(k,async()=>{try{const hashes=[];let used,lastErr;
  for(const opt of q.all){try{if(opt.venue==='Relay')await relayExecute(s,a,tok,amount,opt.q,hashes);else await pcsExecute(s,a,tok,amount,opt,hashes,dst);used=opt;break;}
   catch(e){lastErr=e;if(hashes.length)throw e;}}
  if(!used)throw lastErr||new Error('Swap could not be completed. Nothing was sent.');
  return{hash:hashes[hashes.length-1],text:'Swapped on '+used.venue};}finally{busy.delete(k)}});
 return{job};}
async function apiTransferToken(b){const {s,a,tok}=await findTok(b);
 if(!ethers.isAddress(b.to))throw new Error('Destination address is not valid.');
 if(b.to.toLowerCase()===a.toLowerCase())throw new Error('Destination is the same wallet.');
 let amount;if(b.pct){amount=tok.bal*BigInt(Math.min(100,Math.max(1,Number(b.pct))))/100n;if(!tok.addr&&Number(b.pct)>=100){const fee=await gasFeeBnb();amount=amount>fee?amount-fee:0n;}}else if(b.max){amount=tok.bal;if(!tok.addr){const fee=await gasFeeBnb();amount=amount>fee?amount-fee:0n;}}
 else{try{amount=ethers.parseUnits(String(b.amount||''),tok.dec);}catch{throw new Error('Amount is not valid.');}}
 if(amount<=0n)throw new Error('Amount is too low. A little BNB is kept for network fee.');
 if(amount>tok.bal)throw new Error('Amount is more than the wallet balance.');
 const k=key(s);if(busy.has(k))throw new Error('Work is running on this wallet. Try later.');busy.add(k);
 const job=startJob(k,async()=>{try{const hash=tok.addr?await sendTx(s,a,tok.addr,0n,new ethers.Interface(['function transfer(address to, uint256 amount) returns (bool)']).encodeFunctionData('transfer',[b.to,amount])):await sendTx(s,a,b.to,amount,'0x');
  return{hash,text:nice(amount,tok.dec)+' '+tok.sym+' sent'};}finally{busy.delete(k)}});
 return{job};}


const adminOnly=()=>{if(String(uid())!==String(OWNER_ID))throw new Error('Admin only');};
async function apiManage(){adminOnly();return{offers:offerAdmin.allOffers().map(o=>({id:o.id,title:o.title,active:o.active!==false,paused:!!o.paused,closed:!!o.closed,ownerOnly:!!o.ownerOnly,bonus:o.bonus,bonusPct:o.bonusPct,profit:o.profitUsd||0}))};}
async function apiManageAction(b){adminOnly();const list=offerAdmin.allOffers();const i=list.findIndex(o=>o.id===b.id);
 if(i<0)throw new Error('Offer not found.');
 if(b.action==='delete')list.splice(i,1);
 else if(b.action==='pause'){list[i].active=false;list[i].paused=true;delete list[i].closed;}
 else if(b.action==='resume'){list[i].active=true;delete list[i].paused;delete list[i].closed;delete list[i].autoPaused;}
 else if(b.action==='close'){list[i].active=false;list[i].closed=true;delete list[i].paused;}
 else if(b.action==='golive'){delete list[i].ownerOnly;list[i].active=true;delete list[i].paused;delete list[i].closed;}
 else if(b.action==='bonus'){const v=String(b.value||'').trim();
   if(v.endsWith('%')){list[i].bonusPct=Number(v.slice(0,-1));delete list[i].bonus;}
   else{list[i].bonus=Number(v)||0;delete list[i].bonusPct;}}
 else throw new Error('Unknown action.');
 offerAdmin.writeJson(offerAdmin.OFFERS_FILE,list);return apiManage();}
const apiDrafts=new Map();
async function apiAnalyze(b){adminOnly();const x=await offerAdmin.analyze(String(b.input||''));
 const id=Math.random().toString(36).slice(2,10);apiDrafts.set(id,x);
 return{draft:id,preview:offerAdmin.previewText(x),bad:x.flags.some(f=>f.lvl==='bad'),
  shares:x.shares||null,needBnb:x.needBnb||null,profitBnb:x.profitBnb??null,pool:x.poolFields||[]};}
async function apiPublish(b){adminOnly();const x=apiDrafts.get(b.draft);
 if(!x)throw new Error('Preview expired. Analyze again.');
 if(x.flags.some(f=>f.lvl==='bad'))throw new Error('This offer has a serious problem, it cannot go live.');
 const v=String(b.bonus||'').trim();
 if(v.endsWith('%'))x.bonusPct=Number(v.slice(0,-1));else if(v)x.bonus=Number(v)||0;
 const entry=offerAdmin.publish(x,!!b.testOnly);
 if(x.bonusPct){const list=offerAdmin.allOffers();const o=list.find(z=>z.id===entry.id);o.bonusPct=x.bonusPct;delete o.bonus;offerAdmin.writeJson(offerAdmin.OFFERS_FILE,list);}
 apiDrafts.delete(b.draft);return{offer:entry.id,title:entry.title};}

const API = {
  state: apiState, connect: apiConnect, check: apiCheck, disconnect: apiDisconnect, transfer: apiTransfer,
  swap_quote: apiSwapQuote, swap: apiSwap, offer_check: apiOfferCheck, mint: apiMint, mint_all: apiMintAll,
  sell: apiSell, withdraw: apiWithdraw, tokens: apiTokens, manage: apiManage, manage_action: apiManageAction, analyze: apiAnalyze, publish: apiPublish, swap_best: apiSwapBest, transfer_token: apiTransferToken,
  connect_code: apiConnectCode, connect_status: async () => { const st = apiConn.get(uid()); return st ? { status: st.status, error: st.error } : { status: 'none' }; },
  job: async b => { const j = apiJobs.get(String(b.id)); if (!j || j.u !== uid()) throw new Error('Job not found'); const { u, ...rest } = j; return rest; },
};

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/health') return sendJson(res, 200, { ok: true });
    if (url.pathname === '/' || url.pathname === '/app') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'miniapp.html'))); }
    const m = /^\/api\/(\w+)$/.exec(url.pathname);
    if (!m || !API[m[1]]) { res.writeHead(404); return res.end(); }
    let user; try { user = tgUser(req); } catch { return sendJson(res, 401, { error: 'Open this app from Telegram.' }); }
    const body = req.method === 'POST' ? await readBody(req) : {};
    const out = await als.run(String(user.id), () => API[m[1]](body));
    return sendJson(res, 200, out ?? {});
  } catch (e) { console.error('api', req.url, e.message); return sendJson(res, 400, { error: humanError(e) }); }
}).listen(process.env.PORT || 3000);

(async () => { try { await restoreStateFromChannel(); mergeSeedOffers(); await bot.telegram.deleteWebhook({ drop_pending_updates: false }); const me = await bot.telegram.getMe(); console.log('Telegram connected as @' + me.username); await bot.launch(); console.log('Polling started'); uploadStateToChannel(true).catch(()=>{}); } catch (e) { console.error('launch failed', e.message); } })();
startupReport();
let closing = false;
async function shutdown(sig) {
  if (closing) return; closing = true;
  try { bot.stop(sig); } catch {}
  for (let i = 0; i < 40 && (mintRunning > 0 || busy.size > 0); i++) await new Promise(r => setTimeout(r, 500));  // চলমান মিন্ট/সেল শেষ হওয়ার সুযোগ
  try { flushMsgs(); makeBackup('stop'); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } catch (e) { console.error('shutdown', e.message); }
  process.exit(0);
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
// Lumao new-offer watcher (Dec 29 order): auto-add new live offers, 30% owner / 70% user profit, full detail
const seenOffers=new Set();let watcherInit=false;
async function lumaoWatch(){try{const r=await fetch('https://aiwalletlumao.fun/api/projects');const d=await r.json();
 const list=offerAdmin.allOffers();
 for(const p of (d.projects||[])){const live=p.live||{};const open=p.status==='live'&&!live.paused&&!live.orders_closed;
  if(!open){seenOffers.delete(p.id);continue;}
  const gain=Number(live.net_gain_usdt||0);
  const detail={earnPerTask:+(gain*0.7).toFixed(2),avgProfit:+gain.toFixed(2),
    loss:+(Number(live.est_loss10_bnb||0)*Number(live.bnb_usdt||0)).toFixed(2),
    costBnb:live.mint_cost10_bnb??null,bnbNeeded:live.mint_cost10_bnb!=null?+(Number(live.mint_cost10_bnb)+0.001).toFixed(4):null,
    sharesMinted:live.total_minted??live.shares_minted??null,
    supplyPct:live.supply_progress!=null?+(live.supply_progress*100).toFixed(1):null,
    tokensLeftPct:live.supply_progress!=null?+((1-live.supply_progress)*100).toFixed(1):null,
    poolBnb:live.pool_bnb??null,liquidityUsd:live.pool_bnb!=null&&live.bnb_usdt?+(live.pool_bnb*live.bnb_usdt).toFixed(2):null,
    sellTaxPct:live.sell_tax_bps!=null?live.sell_tax_bps/100:null,
    mintSellEstUsd:live.est_sell10_bnb!=null&&live.bnb_usdt?+(live.est_sell10_bnb*live.bnb_usdt).toFixed(2):null,
    resultUsd:+gain.toFixed(2),unitUsdt:live.unit_usdt??null,updatedAt:Date.now()};
  let o=list.find(z=>z.id===p.id);
  if(!o){
    o={id:p.id,title:(p.name||p.id)+' Mint (10 shares)',active:gain>0,ownerOnly:gain<=0,job:'yibin',shares:10,
      api:'https://aiwalletlumao.fun/x/'+p.id+'/api',bonusPct:70,ownerSharePct:30,profitUsd:+gain.toFixed(2),
      costBnb:String(live.mint_cost10_bnb??''),link:'https://aiwalletlumao.fun/#'+p.id,detail,autoAdded:true,createdAt:Date.now()};
    list.push(o);offerAdmin.writeJson(offerAdmin.OFFERS_FILE,list);researchOffer(p.id).catch(()=>{});
    if(process.env.OWNER_ID){const d=detail;const yn=gain>0?'✅ করা যাবে, লাইভ করে দিছি':'❌ এখন করা যাবে না, প্রফিট নাই বলে লাইভ করি নাই';
      await bot.telegram.sendMessage(process.env.OWNER_ID,
      '🆕 নতুন অফার আসছে: '+(p.name||p.id)+'\n━━━━━━━━━━━━━━\n'+
      '১. করা যাবে কিনা: '+yn+'\n'+
      '২. মোট প্রফিট: ≈ $'+gain.toFixed(2)+'\n'+
      '৩. তোমার ভাগ (30%): $'+(gain*0.3).toFixed(2)+'\n'+
      '৪. ইউজারের ভাগ (70%): $'+(gain*0.7).toFixed(2)+'\n'+
      '৫. বোনাস (প্রতি ওয়ালেট): $'+(d.unitUsdt??'?')+'\n'+
      '৬. মিন্ট খরচ (10 shares): '+(d.costBnb??'?')+' BNB\n'+
      '৭. ওয়ালেটে লাগবে: '+(d.bnbNeeded??'?')+' BNB\n'+
      '৮. বিক্রিতে ফেরত (আনুমানিক): $'+(d.mintSellEstUsd??'?')+'\n'+
      '৯. লস: $'+(d.loss??'?')+'\n'+
      '১০. শেয়ার মিন্ট হইছে: '+(d.sharesMinted??'?')+'\n'+
      '১১. সাপ্লাই: '+(d.supplyPct??'?')+'% শেষ, '+(d.tokensLeftPct??'?')+'% বাকি\n'+
      '১২. পুল: '+(d.poolBnb??'?')+' BNB\n'+
      '১৩. লিকুইডিটি: ≈ $'+(d.liquidityUsd??'?')+'\n'+
      '১৪. বিক্রির ফি: '+(d.sellTaxPct??'?')+'%\n'+
      '১৫. শেষ রেজাল্ট: $'+(d.resultUsd??'?')+'\n'+
      '━━━━━━━━━━━━━━\n🔗 লিংক: https://aiwalletlumao.fun/#'+p.id).catch(()=>{});}
  }else{
    o.detail=detail;if(o.autoAdded){if(o._pendingGain===+gain.toFixed(2)){o.profitUsd=+gain.toFixed(2);}o._pendingGain=+gain.toFixed(2);o.costBnb=String(live.mint_cost10_bnb??o.costBnb);}
    offerAdmin.writeJson(offerAdmin.OFFERS_FILE,list);
  }
  seenOffers.add(p.id);}
 watcherInit=true;}catch(e){console.error('lumaoWatch',e.message)}}
setInterval(()=>lumaoWatch().catch(()=>{}),10_000).unref?.();lumaoWatch().catch(()=>{});
