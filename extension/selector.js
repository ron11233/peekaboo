// Builds a selector for the element a User clicked (Seam 2 of docs/SPEC.md).
// Only simple CSS that both Chromium and cheerio handle: #id, [attr="…"], tag, .class, >
// and :nth-of-type().

const MAX_ALTERNATIVES = 4;
const MAX_DATA_VALUE_LENGTH = 100;
const PREFERRED_DATA = ['data-testid', 'data-test', 'data-qa', 'data-cy'];

const GENERATED_PREFIX =
  /^(?:(?:css|sc|jsx|svelte|emotion|mui|ng|_ngcontent)-|ember|ext-gen)([A-Za-z0-9]+)/;

// Whether an ID or class name looks made by a tool rather than a person.
function looksGenerated(name) {
  // A known prefix followed by digits or a hash: a run with a digit, or mixed case (sc-bdVaJa).
  const rest = GENERATED_PREFIX.exec(name)?.[1];
  if (rest && (/\d/.test(rest) || (/[a-z]/.test(rest) && /[A-Z]/.test(rest)))) return true;
  if (/[:«»]/.test(name)) return true; // React IDs
  const segments = name.split(/[-_]/);
  const hashLike = (s) => (s.length >= 6 && /\d/.test(s) && /[a-z]/i.test(s)) || /\d{5,}$/.test(s);
  return segments.some(hashLike) || name.length > 40;
}

const dataRank = (name) => {
  const i = PREFERRED_DATA.indexOf(name);
  return i === -1 ? PREFERRED_DATA.length : i;
};

// The element's own selectors, best first, each marked stable or not.
function ownSelectors(element) {
  const own = [];
  if (element.id) own.push({ kind: 'id', css: `#${CSS.escape(element.id)}`, stable: !looksGenerated(element.id) });

  [...element.attributes]
    .filter((a) => a.name.startsWith('data-') && a.value.length <= MAX_DATA_VALUE_LENGTH)
    .sort((a, b) => dataRank(a.name) - dataRank(b.name))
    .forEach((a) => own.push({ kind: 'data', css: `[${CSS.escape(a.name)}="${CSS.escape(a.value)}"]`, stable: true }));

  const tag = element.localName;
  const classes = [...element.classList];
  const stableClasses = classes.filter((c) => !looksGenerated(c));
  const withClasses = (list) => tag + list.map((c) => `.${CSS.escape(c)}`).join('');
  if (stableClasses.length) own.push({ kind: 'class', css: withClasses(stableClasses), stable: true });
  if (stableClasses.length < classes.length) own.push({ kind: 'class', css: withClasses(classes), stable: false });
  return own;
}

// The element's step under its parent: its tag, with :nth-of-type() when the tag repeats.
function step(element) {
  const tag = element.localName;
  const same = [...element.parentElement.children].filter((c) => c.localName === tag);
  return same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(element) + 1})` : tag;
}

// The path of steps from below `top` down to the element.
function pathFrom(top, element) {
  const steps = [];
  for (let e = element; e.parentElement && e !== top; e = e.parentElement) steps.unshift(step(e));
  return steps;
}

// For a clicked element: { selector, alternatives } with up to 4 alternatives, best first, or
// null for an element in a shadow root or not attached to the document.
export function buildSelectors(element) {
  if (element?.nodeType !== 1 || element.getRootNode() !== element.ownerDocument) return null;
  const doc = element.ownerDocument;
  const matchesOnlyElement = (css) => {
    const found = doc.querySelectorAll(css);
    return found.length === 1 && found[0] === element;
  };

  const own = ownSelectors(element);

  // Own selectors that do not match the element alone, under the nearest ancestor whose stable
  // ID or data attribute matches only that ancestor, for example `#product-2 > span.price`.
  const anchored = [];
  for (let a = element.parentElement; a; a = a.parentElement) {
    const anchor = ownSelectors(a).find(
      (s) => s.stable && s.kind !== 'class' && doc.querySelectorAll(s.css).length === 1,
    );
    if (!anchor) continue;
    const prefix = [anchor.css, ...pathFrom(a, element.parentElement)].join(' > ');
    const bases = own.filter((s) => s.kind !== 'id');
    if (!bases.some((s) => s.stable && s.kind === 'class')) {
      bases.push({ css: element.localName, stable: true }); // no stable class: the tag alone
    }
    for (const base of bases) {
      if (!matchesOnlyElement(base.css)) anchored.push({ css: `${prefix} > ${base.css}`, stable: base.stable });
    }
    break;
  }

  const ranked = [...own, ...anchored];
  const candidates = [
    ...ranked.filter((s) => s.stable).map((s) => s.css),
    ...ranked.filter((s) => !s.stable).map((s) => s.css),
    pathFrom(null, element).join(' > ') || element.localName,
  ];
  const [selector, ...alternatives] = [...new Set(candidates)].filter(matchesOnlyElement);
  return { selector, alternatives: alternatives.slice(0, MAX_ALTERNATIVES) };
}
