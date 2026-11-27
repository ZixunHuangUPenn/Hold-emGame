// Language switch (English / 中文) shared by index.html and gto.html.
//
// Static text: give an element data-zh="..." (or data-en="..." on a page written in
// Chinese); apply() swaps its innerHTML. data-zh-title / data-en-title do the same
// for the title attribute. Text built in JS uses I18N.t("English", "中文").
// Strings that come from the Python engine (hand names, action badges, awards) are
// translated with phrase().
(function (root) {
  "use strict";
  const KEY = "lang";
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch (e) {}
  const guess = (navigator.language || "").toLowerCase().startsWith("zh") ? "zh" : "en";
  let lang = saved === "zh" || saved === "en" ? saved : guess;
  const listeners = [];

  function apply(scope) {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    (scope || document).querySelectorAll("[data-zh],[data-en]").forEach(el => {
      if (el.dataset.base == null) el.dataset.base = el.innerHTML;
      const v = el.dataset[lang];
      el.innerHTML = v != null ? v : el.dataset.base;
    });
    (scope || document).querySelectorAll("[data-zh-title],[data-en-title]").forEach(el => {
      if (el.dataset.baseTitle == null) el.dataset.baseTitle = el.getAttribute("title") || "";
      const v = el.dataset[lang + "Title"];
      el.setAttribute("title", v != null ? v : el.dataset.baseTitle);
    });
    document.querySelectorAll(".langbtn").forEach(b => {
      b.textContent = lang === "zh" ? "EN" : "中文";
      b.title = lang === "zh" ? "Switch to English" : "切换到中文";
    });
  }

  function set(l) {
    lang = l === "zh" ? "zh" : "en";
    try { localStorage.setItem(KEY, lang); } catch (e) {}
    apply();
    listeners.forEach(fn => fn(lang));
  }

  // ---------------------------------------------------------------- engine phrases
  const HANDS_ZH = {
    "ROYAL FLUSH": "皇家同花顺", "STRAIGHT FLUSH": "同花顺", "FOUR OF A KIND": "四条", "FULL HOUSE": "葫芦",
    "FLUSH": "同花", "STRAIGHT": "顺子", "THREE OF A KIND": "三条", "TWO PAIR": "两对", "PAIR": "一对",
    "HIGH CARD": "高牌", "UNCONTESTED": "无人跟注", "SCOOP": "通吃", "LOW": "低牌",
  };
  const ACT_ZH = {FOLD: "弃牌", CHECK: "过牌", CALL: "跟注", BET: "下注", RAISE: "加注", "ALL-IN": "全下",
    WIN: "赢", POST: "下盲", SB: "小盲", BB: "大盲"};
  const AWARDS_ZH = {
    luck: ["运气王", "比全下胜率多赢的筹码最多"], unlucky: ["最倒霉", "比全下胜率少赢的筹码最多"],
    nit: ["最紧", "玩的手牌最少"], action: ["最松", "玩的手牌最多"],
    aggro: ["侵略者", "翻后下注和加注相对跟注最多"], station: ["跟注站", "摊牌次数最多"],
    bluff: ["诈唬之王", "拿着空气不摊牌赢下底池"], hero: ["英雄跟注", "河牌跟注、用一对或更小的牌赢了"],
    suckout: ["逆转大师", "大劣势全下后赢了"], badbeat: ["爆冷受害者", "大优势全下后输了"],
    pot: ["最大底池", "赢下的单个最大底池"], shove: ["全下机器", "全下次数最多"],
  };
  const VARIANTS_ZH = {
    holdem: "无限注德州", shortdeck: "短牌德州", omaha: "底池限注奥马哈", "omaha-nl": "无限注奥马哈",
    omaha5: "5 张奥马哈", omaha8: "奥马哈高低", pineapple: "3 张底牌德州",
  };
  function phrase(s) {
    if (lang !== "zh" || s == null) return s;
    let out = String(s);
    for (const k of Object.keys(HANDS_ZH).sort((a, b) => b.length - a.length))
      out = out.split(k).join(HANDS_ZH[k]);
    out = out.replace(/^(FOLD|CHECK|CALL|BET|RAISE|ALL-IN|WIN|POST)\b/, m => ACT_ZH[m]);
    out = out.replace(/ TO /g, "到 ");
    return out;
  }
  // award value strings like "+1,234 chips", "3 showdowns", "2 bluffs", "VPIP 34%"
  function awardValue(v) {
    if (lang !== "zh") return v;
    return String(v).replace(/ chips?$/, " 筹码").replace(/ showdowns?$/, " 次摊牌").replace(/ bluffs?$/, " 次诈唬")
      .replace(/ calls?$/, " 次跟注").replace(/ times?$/, " 次").replace(/ all-ins?$/, " 次全下");
  }

  root.I18N = {
    get lang() { return lang; },
    t: (en, zh) => lang === "zh" ? zh : en,
    set, apply, phrase, awardValue,
    toggle: () => set(lang === "zh" ? "en" : "zh"),
    onChange: fn => listeners.push(fn),
    award: code => lang === "zh" ? AWARDS_ZH[code] : null,
    variant: (name, fallback) => lang === "zh" ? (VARIANTS_ZH[name] || (String(name).startsWith("mixed") ? "混合游戏" : fallback)) : fallback,
  };
  document.addEventListener("DOMContentLoaded", () => {
    apply();
    document.querySelectorAll(".langbtn").forEach(b => b.addEventListener("click", e => { e.stopPropagation(); root.I18N.toggle(); }));
  });
})(window);
