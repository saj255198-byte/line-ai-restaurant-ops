// Edge ML 智慧備料推論引擎（讀取 Python Scikit-Learn 匯出的 src/ml-model.js）
// 核心特色：
// 1. 依近 2 年真實細項採購紀錄反推 13 項每日菜單食材（黑白切肉品、當日青菜、麵食 20顆/包；不含週期補貨包材）
// 2. 結合免費 Open-Meteo 台灣 7 天即時天氣預報 + 台灣節日曆 + 時事情境因子
// 3. 颱風／豪雨葉菜價飆漲自動控量（大陸妹／空心菜減量 -25%，豆芽菜平價替代 +15%，避免賣一份賠一份）
// 4. 昨日餘料推估：比對前一營業日實際記帳收入與同星期均值，前日賣淡自動扣減今日補貨量
import { WD, N, todayTW, addDays, wdOf, mean } from './util.js';
import { getSetting } from './db.js';
import { ML_MODEL } from './ml-model.js';

const FIXED_HOLIDAYS = {
  '01-01': '元旦', '02-28': '和平紀念日', '04-04': '兒童節', '04-05': '清明節',
  '05-01': '勞動節', '10-10': '國慶日', '12-25': '聖誕節', '12-31': '跨年夜'
};
const LUNAR_HOLIDAYS = {
  '2026-02-16': '除夕', '2026-02-17': '春節初一', '2026-02-18': '春節初二', '2026-02-19': '春節初三',
  '2026-06-19': '端午節', '2026-09-25': '中秋節',
  '2027-02-05': '除夕', '2027-02-06': '春節初一', '2027-02-07': '春節初二', '2027-02-08': '春節初三',
  '2027-06-09': '端午節', '2027-09-15': '中秋節'
};
const MONTH_TEMP = { 1: 16.5, 2: 17.0, 3: 19.0, 4: 22.5, 5: 25.5, 6: 28.5, 7: 30.0, 8: 29.8, 9: 27.8, 10: 24.5, 11: 21.2, 12: 17.8 };
const MONTH_RAIN = { 1: 42, 2: 45, 3: 46, 4: 44, 5: 55, 6: 52, 7: 38, 8: 45, 9: 48, 10: 44, 11: 42, 12: 40 };

export function getHolidayInfo(dateStr) {
  const name = FIXED_HOLIDAYS[dateStr.slice(5)] || LUNAR_HOLIDAYS[dateStr] || '';
  const next = addDays(dateStr, 1);
  const nextName = FIXED_HOLIDAYS[next.slice(5)] || LUNAR_HOLIDAYS[next] || '';
  return {
    is_holiday: !!name,
    holiday_name: name,
    is_holiday_eve: !name && !!nextName,
    eve_of: nextName
  };
}

/** 抓取免費免金鑰的 Open-Meteo 台灣 7 天預報（逾時或離線自動降級為台北季節氣候均值） */
export async function fetchTaiwanWeather7d() {
  const fallback = {};
  const baseToday = todayTW();
  for (let i = 0; i < 7; i++) {
    const dt = addDays(baseToday, i);
    const m = Number(dt.slice(5, 7));
    fallback[dt] = { temp_c: MONTH_TEMP[m] || 22, rain_prob: MONTH_RAIN[m] || 40, source: 'climate-fallback' };
  }
  try {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 1500);
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=25.033&longitude=121.565&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FTaipei';
    const res = await fetch(url, { signal: ctrl.signal });
    clearTimeout(tid);
    if (!res.ok) return { map: fallback, live: false };
    const j = await res.json();
    const d = j.daily || {};
    const liveMap = { ...fallback };
    (d.time || []).forEach((dt, idx) => {
      const tmax = Number(d.temperature_2m_max?.[idx]);
      const tmin = Number(d.temperature_2m_min?.[idx]);
      const rain = Number(d.precipitation_probability_max?.[idx] ?? 30);
      if (Number.isFinite(tmax) && Number.isFinite(tmin)) {
        liveMap[dt] = {
          temp_c: Math.round(((tmax + tmin) / 2) * 10) / 10,
          temp_min: Math.round(tmin * 10) / 10,
          temp_max: Math.round(tmax * 10) / 10,
          rain_prob: Math.round(rain),
          source: 'open-meteo-live'
        };
      }
    });
    return { map: liveMap, live: true };
  } catch {
    return { map: fallback, live: false };
  }
}

function runRidgeEdge(featObj) {
  const inf = ML_MODEL.edge_inference;
  let y = inf.intercept;
  for (let i = 0; i < inf.features.length; i++) {
    const k = inf.features[i];
    const x = Number(featObj[k] ?? 0);
    const std = inf.scaler_scale[i] || 1;
    const z = (x - inf.scaler_mean[i]) / std;
    y += z * inf.coef[i];
  }
  return Math.max(3000, Math.round(y));
}

/** 推估「前一營業日」的餘料庫存係數 */
function calcCarryover(recentRows) {
  if (!recentRows.length) {
    return { mult: 1.0, delta_pct: 0, status: 'normal', prev_date: '', prev_rev: 0, note: '尚無前日記帳資料，依標準量補貨' };
  }
  const prev = recentRows[0];
  const prevWd = wdOf(prev.date);
  const sameWd = recentRows.slice(1).filter(r => wdOf(r.date) === prevWd).map(r => r.rev);
  const expected = sameWd.length ? mean(sameWd) : mean(recentRows.slice(1).map(r => r.rev));
  if (!expected) {
    return { mult: 1.0, delta_pct: 0, status: 'normal', prev_date: prev.date, prev_rev: prev.rev, note: `前一營業日 (${prev.date}) 實收 $${N(prev.rev)}` };
  }
  const deltaPct = Math.round(((prev.rev - expected) / expected) * 100);
  if (deltaPct <= -10) {
    const mult = Math.max(0.78, Math.round((1 + (deltaPct / 100) * 0.65) * 100) / 100);
    const cutPct = Math.round((1 - mult) * 100);
    return {
      mult, delta_pct: deltaPct, status: 'surplus', prev_date: prev.date, prev_rev: prev.rev,
      note: `🔄 前一營業日 (${prev.date}) 實收 $${N(prev.rev)}（較同星期低 ${Math.abs(deltaPct)}%），推估冰箱尚有餘料，今日補貨自動扣減 -${cutPct}%`
    };
  }
  if (deltaPct >= 12) {
    const mult = Math.min(1.08, Math.round((1 + (deltaPct / 100) * 0.35) * 100) / 100);
    const addPct = Math.round((mult - 1) * 100);
    return {
      mult, delta_pct: deltaPct, status: 'low', prev_date: prev.date, prev_rev: prev.rev,
      note: `🔥 前一營業日 (${prev.date}) 熱銷 $${N(prev.rev)}（較同星期高 +${deltaPct}%），庫存見底，今日補足安全庫存 +${addPct}%`
    };
  }
  return {
    mult: 1.0, delta_pct: deltaPct, status: 'normal', prev_date: prev.date, prev_rev: prev.rev,
    note: `✅ 前一營業日 (${prev.date}) 實收 $${N(prev.rev)}（銷量正常），依標準量補貨`
  };
}

/** 產出指定日期（預設今日）＋未來 7 天的 ML 智慧備料預測報告 */
export async function getMlPrepForecast(db, { targetDate = '', event = 'normal' } = {}, now = Date.now()) {
  const today = todayTW(now);
  const dt = targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate) ? targetDate : today;
  const evKey = ML_MODEL.event_multipliers[event] ? event : 'normal';
  const evInfo = ML_MODEL.event_multipliers[evKey];
  const evNum = evKey === 'normal' ? 0 : -1;

  const [recentRes, wcStr, weatherRes] = await Promise.all([
    db.prepare(
      `SELECT date, SUM(amount) AS rev FROM incomes
       WHERE channel NOT IN ('UberEat', 'FoodPanda')
       GROUP BY date ORDER BY date DESC LIMIT 45`
    ).all(),
    getSetting(db, 'weekly_closed', '[0]'),
    fetchTaiwanWeather7d()
  ]);

  const weeklyClosed = JSON.parse(wcStr || '[0]');
  const recentRows = (recentRes.results || []).map(r => ({ date: r.date, rev: Number(r.rev) || 0 })).filter(r => r.rev > 0);
  const revs = recentRows.map(r => r.rev);
  const roll7 = revs.length ? mean(revs.slice(0, 7)) : 16000;
  const roll14 = revs.length ? mean(revs.slice(0, 14)) : 16000;
  const lag7 = revs.length >= 6 ? revs[5] : roll7;
  const carryover = calcCarryover(recentRows);

  const predictOneDay = (dateStr) => {
    const wd = wdOf(dateStr); // 0=週一 .. 6=週日
    const isOff = weeklyClosed.includes(wd);
    const month = Number(dateStr.slice(5, 7));
    const hol = getHolidayInfo(dateStr);
    const w = weatherRes.map[dateStr] || { temp_c: MONTH_TEMP[month] || 22, rain_prob: MONTH_RAIN[month] || 40, source: 'climate-fallback' };
    const isHeavyRain = w.rain_prob >= 75;
    const isRainy = w.rain_prob >= 60;
    const isCold = w.temp_c <= 18;
    const isHot = w.temp_c >= 31;
    const vegPriceAlert = evKey === 'typhoon' || isHeavyRain;

    // 若平日遇國定／農曆節日（例：週四端午節），直接以假日（週末）特徵水準推估
    const effIsWeekend = (wd >= 5 || hol.is_holiday) ? 1 : 0;
    const rawPred = runRidgeEdge({
      roll_7_mean: roll7,
      roll_14_mean: roll14,
      lag_7_rev: lag7,
      dow_sin: hol.is_holiday && wd < 5 ? Math.sin((2 * Math.PI * 5) / 7) : Math.sin((2 * Math.PI * wd) / 7),
      dow_cos: hol.is_holiday && wd < 5 ? Math.cos((2 * Math.PI * 5) / 7) : Math.cos((2 * Math.PI * wd) / 7),
      is_weekend: effIsWeekend,
      month_sin: Math.sin((2 * Math.PI * month) / 12),
      month_cos: Math.cos((2 * Math.PI * month) / 12),
      is_holiday: hol.is_holiday ? 1 : 0,
      is_holiday_eve: hol.is_holiday_eve ? 1 : 0,
      temp_c: w.temp_c,
      rain_prob: w.rain_prob,
      macro_event: evNum
    });

    let factor = evInfo.factor;
    const factors = [];
    // 節日比照假日水準；放假日前夕（隔天放假，如週五或節日前一天晚上）晚餐生意較好
    if (hol.is_holiday) {
      factor *= 1.05;
      factors.push(`🎉 節日「${hol.holiday_name}」（比照假日水準備料 +5%）`);
    } else if (hol.is_holiday_eve) {
      factor *= 1.08;
      factors.push(`🌙 ${hol.eve_of}前夕（隔天放假，晚餐時段較旺 +8%）`);
    } else if (wd === 4) {
      factor *= 1.04;
      factors.push('🌙 週五晚間（隔天週六放假，晚餐備料 +4%）');
    }

    // 天氣不好時：內用減少，但外送比例大幅上升（需備外送食材，同時平台抽成費用上升）
    let deliveryShare = 0.18;
    if (vegPriceAlert) {
      deliveryShare = 0.35;
      factors.push(`🌀 豪雨／颱風：外送占比升至 35%（抽成成本增加）、葉菜主動控量 -25%、豆芽替代 +15%`);
    } else if (isRainy) {
      deliveryShare = 0.30;
      factor *= 0.98; // 內用雖減，但外送單補上，總出餐僅略降 2%
      factors.push(`🌧 降雨機率 ${w.rain_prob}%：內用減少但外送占比升至 30%（須維持出餐備料）`);
    } else if (w.rain_prob >= 45) {
      deliveryShare = 0.24;
    }

    if (isCold) { factor *= 1.05; factors.push(`🥶 低溫 ${w.temp_c}°C（熱湯麵需求 +10%）`); }
    else if (isHot) { factor *= 0.97; factors.push(`☀️ 高溫 ${w.temp_c}°C`); }
    if (evKey !== 'normal' && evKey !== 'typhoon') {
      factors.push(`📰 ${evInfo.label} (${Math.round((evInfo.factor - 1) * 100)}%)：${evInfo.note}`);
    }
    if (!factors.length) factors.push('☀️ 天氣與外部環境平穩，依歷史週期備料');

    const predRev = isOff ? 0 : Math.round(rawPred * factor);
    const deliveryRev = isOff ? 0 : Math.round(predRev * deliveryShare);
    const deliveryFee = isOff ? 0 : Math.round(deliveryRev * 0.32); // 外送平台平均抽成約 32%
    const delivery = {
      share_pct: Math.round(deliveryShare * 100),
      est_revenue: deliveryRev,
      est_commission: deliveryFee,
      commission_rate: 32,
      net_after_fee: Math.max(0, predRev - deliveryFee)
    };
    const ingredients = ML_MODEL.prep_ratios.map(r => {
      let mult = carryover.mult;
      const tips = [];
      if (carryover.status === 'surplus') tips.push(`扣昨日餘料`);
      else if (carryover.status === 'low') tips.push(`補安全庫存`);

      if (isCold && r.cold_mult > 1.0) {
        mult *= r.cold_mult;
        if (r.group.startsWith('麵食')) tips.push(`天冷熱湯 +${Math.round((r.cold_mult - 1) * 100)}%`);
      }
      if (vegPriceAlert && r.typhoon_veg_mode === 'cut') {
        mult *= 0.75;
        tips.push('⚠️ 菜價貴控量 -25%');
      } else if (vegPriceAlert && r.typhoon_veg_mode === 'sub') {
        mult *= 1.15;
        tips.push('💡 平價替代 +15%');
      }

      const estCost = isOff ? 0 : Math.round(predRev * r.rev_ratio * mult);
      const rawUnits = isOff ? 0 : estCost / r.unit_price;
      const qty = isOff ? 0 : (r.unit === '包'
        ? Math.max(1, Math.ceil(rawUnits))
        : Math.max(0.5, Math.round(rawUnits * 2) / 2));
      const estServings = isOff ? 0 : Math.max(1, Math.round(rawUnits * r.servings_per_unit));

      return {
        group: r.group,
        item: r.item,
        est_servings: estServings,
        serving_unit: r.unit === '包' ? '碗' : '份',
        qty,
        unit: r.unit,
        pack_spec: r.unit === '包' ? '20顆/包' : '',
        est_cost: estCost,
        tip: tips.join('、') || '標準備料'
      };
    });

    return {
      date: dateStr,
      wd,
      wd_label: `週${WD[wd]}`,
      off: isOff,
      weather: w,
      holiday: hol,
      veg_price_alert: vegPriceAlert,
      carryover,
      delivery,
      predicted_revenue: predRev,
      range_low: Math.round(predRev * 0.88),
      range_high: Math.round(predRev * 1.12),
      factors,
      ingredients
    };
  };

  const days7 = [];
  for (let i = 0; i < 7; i++) days7.push(predictOneDay(addDays(today, i)));
  const selected = days7.find(d => d.date === dt) || predictOneDay(dt);

  return {
    selected,
    days7,
    event: { key: evKey, ...evInfo },
    events_available: ML_MODEL.event_multipliers,
    weather_live: weatherRes.live,
    model_report: {
      version: ML_MODEL.version,
      trained_at: ML_MODEL.trained_at,
      dataset: ML_MODEL.dataset,
      models: ML_MODEL.models,
      feature_importance: ML_MODEL.feature_importance
    }
  };
}
