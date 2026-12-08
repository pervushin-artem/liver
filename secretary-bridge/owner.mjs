// От чьего имени пишет секретарь.
//
// Имя владельца аккаунта — данные, а не код: панель общая, а секретарь у
// каждого свой. Поля задаются в secretary.json; падежи — отдельными полями,
// потому что русское имя по падежам машинно не склоняется надёжно, а промпт
// с «написал бы сам Ивана» модель читает как ошибку и начинает исправлять.
//
//   ownerName              — именительный: «Иван»
//   ownerNameGenitive      — родительный:  «Ивана»   («из сообщения Ивана»)
//   ownerNameDative        — дательный:    «Ивану»   («передай Ивану»)
//   ownerNameInstrumental  — творительный: «Иваном»  («с самим Иваном»)
//   ownerFullNameGenitive  — полное имя в родительном: «Ивана Петрова»
//   ownerBusiness          — приложение к имени, в родительном: «владельца проекта X»
//
// Не заданы — нейтральное «владелец аккаунта» во всех падежах.

const NEUTRAL = {
  nom: "владелец аккаунта",
  gen: "владельца аккаунта",
  dat: "владельцу аккаунта",
  ins: "владельцем аккаунта",
};

function text(value) {
  return value === undefined || value === null ? "" : String(value).trim();
}

export function ownerNames(source = {}) {
  const nom = text(source.ownerName);
  if (!nom) return { ...NEUTRAL, fullGen: NEUTRAL.gen, business: text(source.ownerBusiness) };
  const gen = text(source.ownerNameGenitive) || nom;
  return {
    nom,
    gen,
    dat: text(source.ownerNameDative) || nom,
    ins: text(source.ownerNameInstrumental) || nom,
    fullGen: text(source.ownerFullNameGenitive) || gen,
    business: text(source.ownerBusiness),
  };
}

/** С заглавной — для начала предложения. */
export function cap(value) {
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}
