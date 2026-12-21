// 由 ml/train_prep_model.py (Python Scikit-Learn) 自動訓練並匯出，供 Cloudflare Workers 零延遲推論
export const ML_MODEL = {
  "version": "1.0-sklearn",
  "trained_at": "2026-12-15 13:57:59",
  "dataset": {
    "total_open_days": 1526,
    "detail_purchase_days": 603,
    "train_days": 1220,
    "test_days": 306,
    "date_from": "2022-01-08",
    "date_to": "2026-12-12",
    "split_method": "Chronological 80/20 Time-Series Split (無未來資料洩漏)"
  },
  "models": [
    {
      "name": "Baseline (同星期 4 週移動平均)",
      "key": "baseline",
      "mae": 1741.3,
      "rmse": 2141.7,
      "mape": 8.43,
      "r2": 0.7197,
      "is_best": false
    },
    {
      "name": "Ridge Regression (L2 正則化)",
      "key": "ridge",
      "mae": 1663.0,
      "rmse": 2105.4,
      "mape": 7.89,
      "r2": 0.7291,
      "is_best": false
    },
    {
      "name": "Random Forest Regressor",
      "key": "rf",
      "mae": 1674.2,
      "rmse": 2080.4,
      "mape": 7.87,
      "r2": 0.7355,
      "is_best": false
    },
    {
      "name": "Gradient Boosting Regressor",
      "key": "gbr",
      "mae": 1633.1,
      "rmse": 2028.4,
      "mape": 7.67,
      "r2": 0.7486,
      "is_best": true
    }
  ],
  "feature_importance": [
    {
      "feature": "dow_sin",
      "label": "星期週期 (sin)",
      "importance": 41.6
    },
    {
      "feature": "is_weekend",
      "label": "是否週末",
      "importance": 30.0
    },
    {
      "feature": "roll_7_mean",
      "label": "近 7 日平均營收",
      "importance": 17.2
    },
    {
      "feature": "roll_14_mean",
      "label": "近 14 日平均營收",
      "importance": 5.8
    },
    {
      "feature": "lag_7_rev",
      "label": "上週同星期營收",
      "importance": 2.5
    },
    {
      "feature": "dow_cos",
      "label": "星期週期 (cos)",
      "importance": 1.0
    },
    {
      "feature": "temp_c",
      "label": "當日預報氣溫 (°C)",
      "importance": 0.6
    },
    {
      "feature": "month_sin",
      "label": "季節週期 (sin)",
      "importance": 0.5
    }
  ],
  "edge_inference": {
    "model": "Ridge(alpha=15.0) + Weather/Holiday/Macro Domain Adjustment",
    "features": [
      "roll_7_mean",
      "roll_14_mean",
      "lag_7_rev",
      "dow_sin",
      "dow_cos",
      "is_weekend",
      "month_sin",
      "month_cos",
      "is_holiday",
      "is_holiday_eve",
      "temp_c",
      "rain_prob",
      "macro_event"
    ],
    "scaler_mean": [
      18759.1057,
      18754.4925,
      18755.6356,
      0.0,
      -0.1667,
      0.3336,
      -0.0164,
      -0.0216,
      0.0347,
      0.036,
      23.4773,
      44.7359,
      -0.0085
    ],
    "scaler_scale": [
      1982.4457,
      1890.1183,
      3973.809,
      0.7641,
      0.6232,
      0.4715,
      0.7081,
      0.7056,
      0.1831,
      0.1864,
      5.3069,
      22.0294,
      0.3385
    ],
    "coef": [
      705.064,
      732.6852,
      596.1812,
      -805.4992,
      407.6885,
      1746.3436,
      -48.533,
      -148.7586,
      -59.506,
      -16.8502,
      -164.8413,
      -3.6745,
      81.9027
    ],
    "intercept": 18771.36
  },
  "prep_ratios": [
    {
      "group": "黑白切／肉品",
      "item": "溫體豬肉（肉燥／肉羹）",
      "unit": "台斤",
      "unit_price": 170.0,
      "servings_per_unit": 12.0,
      "rev_ratio": 0.05644,
      "cold_mult": 1.04,
      "typhoon_veg_mode": "none"
    },
    {
      "group": "黑白切／肉品",
      "item": "嘴邊肉",
      "unit": "台斤",
      "unit_price": 190.0,
      "servings_per_unit": 6.2,
      "rev_ratio": 0.03019,
      "cold_mult": 1.02,
      "typhoon_veg_mode": "none"
    },
    {
      "group": "黑白切／肉品",
      "item": "肝連",
      "unit": "台斤",
      "unit_price": 195.0,
      "servings_per_unit": 6.2,
      "rev_ratio": 0.03008,
      "cold_mult": 1.02,
      "typhoon_veg_mode": "none"
    },
    {
      "group": "黑白切／肉品",
      "item": "大腸頭",
      "unit": "台斤",
      "unit_price": 220.0,
      "servings_per_unit": 5.5,
      "rev_ratio": 0.03014,
      "cold_mult": 1.04,
      "typhoon_veg_mode": "none"
    },
    {
      "group": "黑白切／肉品",
      "item": "粉腸",
      "unit": "台斤",
      "unit_price": 175.0,
      "servings_per_unit": 6.2,
      "rev_ratio": 0.02069,
      "cold_mult": 1.0,
      "typhoon_veg_mode": "none"
    },
    {
      "group": "黑白切／肉品",
      "item": "三層肉",
      "unit": "台斤",
      "unit_price": 165.0,
      "servings_per_unit": 5.5,
      "rev_ratio": 0.02076,
      "cold_mult": 1.0,
      "typhoon_veg_mode": "none"
    },
    {
      "group": "當日青菜",
      "item": "大陸妹",
      "unit": "台斤",
      "unit_price": 48.0,
      "servings_per_unit": 4.0,
      "rev_ratio": 0.03562,
      "cold_mult": 1.0,
      "typhoon_veg_mode": "cut"
    },
    {
      "group": "當日青菜",
      "item": "空心菜／菠菜",
      "unit": "台斤",
      "unit_price": 45.0,
      "servings_per_unit": 4.0,
      "rev_ratio": 0.034,
      "cold_mult": 1.0,
      "typhoon_veg_mode": "cut"
    },
    {
      "group": "當日青菜",
      "item": "豆芽菜與蔥蒜",
      "unit": "台斤",
      "unit_price": 28.0,
      "servings_per_unit": 8.0,
      "rev_ratio": 0.02458,
      "cold_mult": 1.02,
      "typhoon_veg_mode": "sub"
    },
    {
      "group": "麵食（20顆/包）",
      "item": "意麵",
      "unit": "包",
      "unit_price": 180.0,
      "servings_per_unit": 20.0,
      "rev_ratio": 0.03666,
      "cold_mult": 1.1,
      "typhoon_veg_mode": "none"
    },
    {
      "group": "麵食（20顆/包）",
      "item": "油麵",
      "unit": "包",
      "unit_price": 150.0,
      "servings_per_unit": 20.0,
      "rev_ratio": 0.0267,
      "cold_mult": 1.08,
      "typhoon_veg_mode": "none"
    },
    {
      "group": "麵食（20顆/包）",
      "item": "陽春麵",
      "unit": "包",
      "unit_price": 150.0,
      "servings_per_unit": 20.0,
      "rev_ratio": 0.02248,
      "cold_mult": 1.1,
      "typhoon_veg_mode": "none"
    },
    {
      "group": "麵食（20顆/包）",
      "item": "米粉與粿仔條",
      "unit": "包",
      "unit_price": 160.0,
      "servings_per_unit": 20.0,
      "rev_ratio": 0.01626,
      "cold_mult": 1.08,
      "typhoon_veg_mode": "none"
    }
  ],
  "event_multipliers": {
    "normal": {
      "label": "一般營業日",
      "factor": 1.0,
      "note": "無特殊外部事件"
    },
    "typhoon": {
      "label": "颱風／豪雨菜價飆漲",
      "factor": 0.92,
      "note": "內用降、外送占比升至 35%，葉菜主動控量 -25% 防賣一份賠一份"
    },
    "election": {
      "label": "選舉造勢期間",
      "factor": 0.91,
      "note": "客群前往造勢場領便當分流，來客反而下滑約 9%"
    },
    "stock_drop": {
      "label": "股市大跌／景氣保守",
      "factor": 0.94,
      "note": "消費趨於保守，高單價黑白切略減約 6%"
    }
  }
};
