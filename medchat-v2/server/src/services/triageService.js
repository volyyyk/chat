'use strict';

/**
 * Rule-based triage for the virtual waiting room.
 * Deterministic, explainable red-flag rules written in Russian; vitals are
 * classified by rpmService. The result is advisory (triage is not a
 * diagnosis); an emergency level always tells the patient to seek urgent
 * care and flags the entry first in the clinic queue.
 */

const { classifyVital } = require('./rpmService');

const LEVEL_ORDER = { routine: 0, semi_urgent: 1, urgent: 2, emergency: 3 };

const RULES = Object.freeze([
  {
    id: 'chest_pain',
    level: 'emergency',
    score: 100,
    label: 'боль в груди / давление в груди',
    pattern: /боль в груди|давящ[а-я]*\s+груд|сжима[а-я]*\s+груд|грудн[а-я]*\s+боль|болит грудь/,
  },
  {
    id: 'dyspnea',
    level: 'emergency',
    score: 100,
    label: 'выраженная одышка / нехватка воздуха',
    pattern: /не хватает воздуха|тяжело дышать|сильн[а-я]*\s+одышк|задыха|удушье/,
  },
  {
    id: 'stroke_signs',
    level: 'emergency',
    score: 100,
    label: 'признаки инсульта',
    pattern: /перекос[а-я]*\s+лиц|онеме[а-я]*\s+(рук|ног|половин)|нарушен[а-я]*\s+реч|инсульт|не поднимается рука/,
  },
  {
    id: 'unconscious',
    level: 'emergency',
    score: 100,
    label: 'потеря сознания / судороги',
    pattern: /потер[а-я]*\s+сознан|обморок|без сознания|судорог|эпилеп/,
  },
  {
    id: 'bleeding',
    level: 'emergency',
    score: 100,
    label: 'сильное кровотечение',
    pattern: /кровотечен[а-я]*\s+не\s+останавл|сильн[а-я]*\s+кровотеч|рвота кровью|кровь в стуле|черный стул/,
  },
  {
    id: 'self_harm',
    level: 'emergency',
    score: 100,
    label: 'риск самоповреждения',
    pattern: /суицид|самоповреж|не хочу жить|покончить|навредить себе/,
  },
  {
    id: 'anaphylaxis',
    level: 'emergency',
    score: 100,
    label: 'отёк дыхательных путей / анафилаксия',
    pattern: /отек[а-я]*\s+(язык|горл|губ)|анафилакс/,
  },
  {
    id: 'high_fever',
    level: 'urgent',
    score: 60,
    label: 'высокая температура (39 °C и выше)',
    pattern: /(температур[а-я]*\s*(39|40)|39[.,]\d|40[.,]\d|39\b.*(температур|жар)|высок[а-я]*\s+температур)/,
  },
  {
    id: 'dehydration',
    level: 'urgent',
    score: 55,
    label: 'отказ от питья / выраженная вялость',
    pattern: /отказ[а-я]*\s*(от\s+)?пить|не\s+пьет|не\s+пьёт|вял[а-я]*|спутан[а-я]*\s+сознан/,
  },
  {
    id: 'vomiting',
    level: 'urgent',
    score: 50,
    label: 'многократная рвота',
    pattern: /многократн[а-я]*\s+рвот|рвота\s+(более|раз|сутки|несколько)/,
  },
  {
    id: 'severe_pain',
    level: 'urgent',
    score: 50,
    label: 'сильная боль',
    pattern: /сильн[а-я]*\s+боль|невыносим[а-я]*\s+боль|боль\s+10\s*\/\s*10/,
  },
  {
    id: 'fever_38',
    level: 'semi_urgent',
    score: 30,
    label: 'температура 38 °C и выше',
    pattern: /(температур[а-я]*\s*38|38[.,]\d|38\b.*(температур|жар))/,
  },
  {
    id: 'blood_in_urine',
    level: 'semi_urgent',
    score: 35,
    label: 'кровь в моче или мокроте',
    pattern: /кровь в (моче|мокроте)|моча.*кров|алая кровь/,
  },
  {
    id: 'prolonged_symptoms',
    level: 'semi_urgent',
    score: 25,
    label: 'симптомы длятся более 2 недель',
    pattern: /(две|2|три|3)\s+недел[а-я]*\s+(болит|кашел|температур|беспоко)/,
  },
  {
    id: 'allergic_rash',
    level: 'semi_urgent',
    score: 25,
    label: 'сыпь / аллергическая реакция',
    pattern: /сыпь|крапивниц|аллергическ[а-я]*\s+реакц/,
  },
]);

const LEVEL_ACTIONS = Object.freeze({
  emergency: 'Рекомендуется срочно вызвать скорую помощь (103/112) или обратиться в приёмное отделение. Не ждите очереди.',
  urgent: 'Рекомендуется обратиться к врачу в течение 2–4 часов; при ухудшении — вызвать скорую помощь.',
  semi_urgent: 'Рекомендуется записаться на приём в течение 24–48 часов; следите за самочувствием.',
  routine: 'Плановая консультация в порядке очереди.',
});

function normalizeText(value) {
  if (Array.isArray(value)) return value.map((v) => String(v)).join(' ');
  if (value && typeof value === 'object') {
    return Object.values(value).map((v) => String(v)).join(' ');
  }
  return String(value || '');
}

function assessTriage({ reason, symptoms, ageYears, vitals = [] } = {}) {
  const text = normalizeText(reason) + ' ' + normalizeText(symptoms);
  const normalized = text.toLowerCase().replace(/ё/g, 'е');
  const matched = [];
  const redFlags = [];
  let score = 0;
  let level = 'routine';

  for (const rule of RULES) {
    if (!rule.pattern.test(normalized)) continue;
    matched.push({ id: rule.id, level: rule.level, label: rule.label, score: rule.score });
    score += rule.score;
    if (rule.level === 'emergency') {
      redFlags.push(rule.label);
    }
    if (LEVEL_ORDER[rule.level] > LEVEL_ORDER[level]) level = rule.level;
  }

  // Child with fever >= 38 °C is at least urgent.
  if (Number.isFinite(Number(ageYears)) && Number(ageYears) <= 3 && Number(ageYears) >= 0) {
    if (/температур|жар/.test(normalized) && /(3[89]|40)/.test(normalized)) {
      matched.push({ id: 'infant_fever', level: 'urgent', label: 'лихорадка у ребёнка до 3 лет', score: 60 });
      score += 60;
      if (LEVEL_ORDER.urgent > LEVEL_ORDER[level]) level = 'urgent';
    }
  }

  for (const vital of Array.isArray(vitals) ? vitals : []) {
    if (!vital || !vital.type) continue;
    const info = classifyVital(vital.type, Number(vital.value), vital.secondaryValue);
    if (info.flag === 'critical') {
      matched.push({ id: `vital_critical_${vital.type}`, level: 'emergency', label: `критический показатель: ${vital.type}`, score: 90 });
      redFlags.push(`критический показатель: ${vital.type}`);
      score += 90;
      level = 'emergency';
    } else if (info.flag === 'high' || info.flag === 'low') {
      matched.push({ id: `vital_${info.flag}_${vital.type}`, level: 'semi_urgent', label: `отклонение показателя: ${vital.type}`, score: 20 });
      score += 20;
      if (LEVEL_ORDER.semi_urgent > LEVEL_ORDER[level]) level = 'semi_urgent';
    }
  }

  score = Math.min(100, score);
  if (level === 'routine' && score > 0) level = 'semi_urgent';

  return {
    level,
    score,
    reasons: matched.map((m) => m.label),
    redFlags,
    matchedRules: matched.map((m) => m.id),
    requiresImmediateCare: level === 'emergency',
    recommendedAction: LEVEL_ACTIONS[level],
    disclaimer: 'Сортировка выполнена автоматически по правилам и не является диагнозом. Окончательное решение принимает врач.',
  };
}

function levelRank(level) {
  return LEVEL_ORDER[level] ?? 0;
}

module.exports = {
  RULES,
  LEVEL_ACTIONS,
  LEVEL_ORDER,
  assessTriage,
  levelRank,
};
