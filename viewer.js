const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const RDF_FIRST = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#first';
const RDF_REST = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#rest';
const RDF_NIL = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#nil';
const XSD_BOOLEAN = 'http://www.w3.org/2001/XMLSchema#boolean';
const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';
const XSD_DECIMAL = 'http://www.w3.org/2001/XMLSchema#decimal';
const XSD_DOUBLE = 'http://www.w3.org/2001/XMLSchema#double';
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';

function parseTurtle(text) {
  let pos = 0;
  const len = text.length;
  const prefixes = {};
  let baseIri = '';
  const triples = [];
  let bnodeCounter = 0;

  function eof() { return pos >= len; }
  function err(msg) {
    const context = text.slice(Math.max(0, pos - 40), pos + 40).replace(/\n/g, '\\n');
    throw new Error(msg + ' (near: "' + context + '")');
  }

  function skipWs() {
    while (!eof()) {
      const c = text[pos];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') { pos++; continue; }
      if (c === '#') { while (!eof() && text[pos] !== '\n') pos++; continue; }
      break;
    }
  }

  function startsWith(s) { return text.startsWith(s, pos); }

  function resolveIri(iri) {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(iri)) return iri;
    if (baseIri) {
      try { return new URL(iri, baseIri).toString(); } catch (e) { /* fall through */ }
    }
    return iri;
  }

  function readEscapedUntil(closer) {
    let buf = '';
    while (!eof() && !startsWith(closer)) {
      if (text[pos] === '\\') {
        buf += unescapeOne();
      } else {
        buf += text[pos];
        pos++;
      }
    }
    if (eof()) err('unterminated literal/IRI (expected "' + closer + '")');
    return buf;
  }

  function unescapeOne() {
    pos++; // skip backslash
    const c = text[pos];
    if (c === 'u') { const hex = text.slice(pos + 1, pos + 5); pos += 5; return String.fromCodePoint(parseInt(hex, 16)); }
    if (c === 'U') { const hex = text.slice(pos + 1, pos + 9); pos += 9; return String.fromCodePoint(parseInt(hex, 16)); }
    const map = { n: '\n', t: '\t', r: '\r', '"': '"', "'": "'", '\\': '\\', b: '\b', f: '\f' };
    pos++;
    return map[c] !== undefined ? map[c] : c;
  }

  function parseIriRef() {
    pos++; // skip '<'
    const iri = readEscapedUntil('>');
    pos++; // skip '>'
    return resolveIri(iri);
  }

  function parsePrefixedName() {
    const start = pos;
    let prefix = '';
    while (!eof() && /[A-Za-z0-9_.-]/.test(text[pos])) { prefix += text[pos]; pos++; }
    if (text[pos] !== ':') { pos = start; return null; }
    pos++; // consume ':'
    let local = '';
    while (!eof()) {
      const c = text[pos];
      if (c === '\\') { local += text[pos + 1]; pos += 2; continue; }
      if (/[A-Za-z0-9_.%-]/.test(c)) { local += c; pos++; continue; }
      break;
    }
    // PN_LOCAL can't end in an unescaped '.': a trailing dot is almost
    // always the statement terminator that got swept up by the scan.
    while (local.endsWith('.')) { local = local.slice(0, -1); pos--; }
    if (!(prefix in prefixes)) { pos = start; return null; }
    return { type: 'iri', value: prefixes[prefix] + local };
  }

  function parseBnodeLabel() {
    pos += 2; // skip '_:'
    let label = '';
    while (!eof() && /[A-Za-z0-9_.-]/.test(text[pos])) { label += text[pos]; pos++; }
    while (label.endsWith('.')) { label = label.slice(0, -1); pos--; }
    return { type: 'bnode', value: '_:' + label };
  }

  function parseLiteral() {
    const quote = text[pos];
    const triple = startsWith(quote + quote + quote);
    const closer = triple ? quote + quote + quote : quote;
    pos += closer.length;
    const value = readEscapedUntil(closer);
    pos += closer.length;
    let datatype = null, lang = null;
    if (text[pos] === '@') {
      pos++;
      let l = '';
      while (!eof() && /[A-Za-z0-9-]/.test(text[pos])) { l += text[pos]; pos++; }
      lang = l;
    } else if (startsWith('^^')) {
      pos += 2;
      skipWs();
      const dt = text[pos] === '<' ? { type: 'iri', value: parseIriRef() } : parsePrefixedName();
      if (dt) datatype = dt.value;
    }
    return { type: 'literal', value, datatype: datatype || (lang ? null : XSD_STRING), lang };
  }

  function tryParseNumericLiteral() {
    const m = /^[+-]?(\d+\.\d+[eE][+-]?\d+|\.\d+[eE][+-]?\d+|\d+[eE][+-]?\d+|\d+\.\d+|\d+)/.exec(text.slice(pos));
    if (!m) return null;
    const tok = m[0];
    pos += tok.length;
    let datatype = XSD_INTEGER;
    if (/[eE]/.test(tok)) datatype = XSD_DOUBLE;
    else if (tok.includes('.')) datatype = XSD_DECIMAL;
    return { type: 'literal', value: tok, datatype };
  }

  function parsePredicate() {
    skipWs();
    if (text[pos] === 'a' && /\s/.test(text[pos + 1] || ' ')) { pos++; return { type: 'iri', value: RDF_TYPE }; }
    if (text[pos] === '<') return { type: 'iri', value: parseIriRef() };
    const pn = parsePrefixedName();
    if (!pn) err('expected a predicate (IRI or prefixed name)');
    return pn;
  }

  function parseObject() {
    skipWs();
    const c = text[pos];
    if (c === '[') return parseBlankNodePropertyList();
    if (c === '(') return parseCollection();
    if (c === '"' || c === "'") return parseLiteral();
    if (c === '_' && text[pos + 1] === ':') return parseBnodeLabel();
    if (c === '<') return { type: 'iri', value: parseIriRef() };
    if (/[0-9+-]/.test(c)) {
      const num = tryParseNumericLiteral();
      if (num) return num;
    }
    if (startsWith('true') && !/[A-Za-z0-9_]/.test(text[pos + 4] || '')) { pos += 4; return { type: 'literal', value: 'true', datatype: XSD_BOOLEAN }; }
    if (startsWith('false') && !/[A-Za-z0-9_]/.test(text[pos + 5] || '')) { pos += 5; return { type: 'literal', value: 'false', datatype: XSD_BOOLEAN }; }
    const pn = parsePrefixedName();
    if (pn) return pn;
    err('unexpected token while reading an object');
  }

  function parseBlankNodePropertyList() {
    pos++; // skip '['
    const term = { type: 'bnode', value: '_:anon' + (bnodeCounter++) };
    skipWs();
    if (text[pos] === ']') { pos++; return term; }
    parsePredicateObjectList(term);
    skipWs();
    if (text[pos] !== ']') err('expected "]"');
    pos++;
    return term;
  }

  function parseCollection() {
    pos++; // skip '('
    skipWs();
    const items = [];
    while (!eof() && text[pos] !== ')') {
      items.push(parseObject());
      skipWs();
    }
    if (text[pos] !== ')') err('expected ")"');
    pos++;
    let tail = { type: 'iri', value: RDF_NIL };
    for (let i = items.length - 1; i >= 0; i--) {
      const node = '_:anon' + (bnodeCounter++);
      triples.push({ s: node, p: RDF_FIRST, o: items[i] });
      triples.push({ s: node, p: RDF_REST, o: tail });
      tail = { type: 'bnode', value: node };
    }
    return tail;
  }

  function parseSubject() {
    skipWs();
    const c = text[pos];
    if (c === '[') return parseBlankNodePropertyList();
    if (c === '(') return parseCollection();
    if (c === '<') return { type: 'iri', value: parseIriRef() };
    if (c === '_' && text[pos + 1] === ':') return parseBnodeLabel();
    const pn = parsePrefixedName();
    if (!pn) err('expected a subject (IRI, prefixed name, or blank node)');
    return pn;
  }

  function parseObjectList(subjectTerm, predTerm) {
    while (true) {
      const objTerm = parseObject();
      triples.push({ s: subjectTerm.value, p: predTerm.value, o: objTerm });
      skipWs();
      if (text[pos] === ',') { pos++; continue; }
      break;
    }
  }

  function parsePredicateObjectList(subjectTerm) {
    while (true) {
      skipWs();
      if (eof() || text[pos] === '.' || text[pos] === ']' || text[pos] === ')') break;
      const predTerm = parsePredicate();
      parseObjectList(subjectTerm, predTerm);
      skipWs();
      if (text[pos] === ';') { pos++; continue; }
      break;
    }
  }

  function parseDirective() {
    if (/^@?prefix/i.test(text.slice(pos))) {
      const isAt = text[pos] === '@';
      pos += isAt ? 7 : 6;
      skipWs();
      let label = '';
      while (!eof() && /[A-Za-z0-9_.-]/.test(text[pos])) { label += text[pos]; pos++; }
      if (text[pos] !== ':') err('expected ":" in prefix directive');
      pos++;
      skipWs();
      if (text[pos] !== '<') err('expected an IRI in prefix directive');
      const iri = parseIriRef();
      prefixes[label] = iri;
      skipWs();
      if (text[pos] === '.') pos++;
      return true;
    }
    if (/^@?base/i.test(text.slice(pos))) {
      const isAt = text[pos] === '@';
      pos += isAt ? 5 : 4;
      skipWs();
      if (text[pos] !== '<') err('expected an IRI in base directive');
      baseIri = parseIriRef();
      skipWs();
      if (text[pos] === '.') pos++;
      return true;
    }
    return false;
  }

  while (true) {
    skipWs();
    if (eof()) break;
    if (parseDirective()) continue;
    const subjectTerm = parseSubject();
    parsePredicateObjectList(subjectTerm);
    skipWs();
    if (text[pos] !== '.') err('expected "." to end a statement');
    pos++;
  }

  return { triples, prefixes };
}

// ---------------------------------------------------------------------
// IRI shortening for data not covered by the shape — uses whatever
// @prefix declarations were in the loaded file itself (falls back to a
// humanized guess from the local name if no prefix matches).
// ---------------------------------------------------------------------

function compactIri(iri, prefixes) {
  let bestPrefix = null, bestNsLen = -1;
  for (const [p, ns] of Object.entries(prefixes || {})) {
    if (ns && iri.startsWith(ns) && ns.length > bestNsLen) {
      bestPrefix = p;
      bestNsLen = ns.length;
    }
  }
  if (bestPrefix === null) return null;
  return (bestPrefix ? bestPrefix + ':' : ':') + iri.slice(bestNsLen);
}

function localNameOf(iri) {
  const idx = Math.max(iri.lastIndexOf('#'), iri.lastIndexOf('/'));
  return idx >= 0 ? iri.slice(idx + 1) : iri;
}

function humanizeLocalName(name) {
  const spaced = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
  return spaced.replace(/\b\w/g, c => c.toUpperCase()) || name;
}

function describeIri(iri, prefixes) {
  const compact = compactIri(iri, prefixes);
  const local = localNameOf(iri);
  return {
    label: humanizeLocalName(local),
    compact: compact || local,
    iri,
  };
}

// ---------------------------------------------------------------------
// Map parsed triples onto the form's schema tree, reusing the same
// state shape (and the same applyState()) that save/restore progress
// uses, so filling from Turtle behaves exactly like restoring a draft.
// ---------------------------------------------------------------------


// ---------------------------------------------------------------------
// Value formatting — turn a parsed RDF term into readable, typed HTML.
// ---------------------------------------------------------------------

function escapeHtml(s) {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

function isLikelyDate(datatype) {
  return datatype && /#(date|dateTime)$/.test(datatype);
}

function formatDateValue(value, datatype) {
  const d = new Date(value);
  if (isNaN(d.getTime())) return null;
  const isDateOnly = /#date$/.test(datatype) && !/T/.test(value);
  const opts = isDateOnly
    ? { year: 'numeric', month: 'long', day: 'numeric' }
    : { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' };
  try {
    return d.toLocaleString(undefined, opts);
  } catch (e) {
    return null;
  }
}

function renderValueRow(term, prop) {
  const row = document.createElement('div');
  row.className = 'value-row';

  if (term.type === 'iri') {
    const a = document.createElement('a');
    a.className = 'value-iri';
    a.href = term.value;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = term.value;
    row.appendChild(a);
    return row;
  }

  if (term.type === 'bnode') {
    row.textContent = '(blank node ' + term.value + ')';
    row.style.color = 'var(--ink-faint)';
    row.style.fontStyle = 'italic';
    return row;
  }

  // literal
  const datatype = term.datatype || (prop && prop.datatype);
  if (datatype && /#boolean$/.test(datatype)) {
    const isTrue = term.value === 'true' || term.value === '1';
    const span = document.createElement('span');
    span.className = 'value-bool ' + (isTrue ? 'true' : 'false');
    span.textContent = isTrue ? '\u2713 Yes' : '\u2717 No';
    row.appendChild(span);
    return row;
  }
  if (isLikelyDate(datatype)) {
    const formatted = formatDateValue(term.value, datatype);
    if (formatted) {
      const span = document.createElement('span');
      span.className = 'value-datetime';
      span.textContent = formatted;
      const raw = document.createElement('span');
      raw.className = 'raw-iso';
      raw.textContent = '(' + term.value + ')';
      span.appendChild(raw);
      row.appendChild(span);
      return row;
    }
  }

  row.textContent = term.value;
  if (term.lang) {
    const chip = document.createElement('span');
    chip.className = 'value-lang-chip';
    chip.textContent = term.lang;
    row.appendChild(chip);
  }
  return row;
}

// ---------------------------------------------------------------------
// Rendering — generic, recursive: mirrors the schema tree to any depth.
// Only fields with data are shown; required-but-empty fields render a
// muted "not provided" placeholder instead of being hidden entirely,
// which doubles as a lightweight completeness check on the data.
// ---------------------------------------------------------------------

// ---------------------------------------------------------------------
// Generic rendering — for data the shape doesn't describe: properties
// with no matching sh:property, and (when followed) the resources they
// point at. Visually distinct from the shape-driven tree (dashed,
// neutral-toned) so it's clear what's shape-verified vs. just present
// in the file. A single visited-set is threaded through the whole
// render (shape-driven and generic alike) so the same subject is never
// expanded twice — both a cycle guard and a de-duplication measure.
// ---------------------------------------------------------------------

function extraTriplesFor(subject, schema, triples) {
  const known = new Set((schema ? schema.properties : []).map(p => p.path));
  return triples.filter(t => t.s === subject && t.p !== RDF_TYPE && !known.has(t.p));
}

function groupByPredicate(triples) {
  const byPred = new Map();
  triples.forEach(t => {
    if (!byPred.has(t.p)) byPred.set(t.p, []);
    byPred.get(t.p).push(t);
  });
  return byPred;
}

function renderGenericFieldGroup(predicateIri, group, triples, prefixes, visited) {
  const info = describeIri(predicateIri, prefixes);
  const wrap = document.createElement('div');
  wrap.className = 'field-group generic-field';

  const label = document.createElement('div');
  label.className = 'field-label';
  label.textContent = info.label;
  wrap.appendChild(label);

  const iriLine = document.createElement('div');
  iriLine.className = 'property-iri';
  iriLine.textContent = info.compact;
  iriLine.title = info.iri;
  wrap.appendChild(iriLine);

  const valuesEl = document.createElement('div');
  valuesEl.className = 'field-values';
  group.forEach(t => {
    const isRef = (t.o.type === 'iri' || t.o.type === 'bnode');
    const hasOwnData = isRef && triples.some(x => x.s === t.o.value);
    if (hasOwnData) {
      valuesEl.appendChild(renderGenericResourceCard(t.o.value, triples, prefixes, visited));
    } else {
      valuesEl.appendChild(renderValueRow(t.o, null));
    }
  });
  wrap.appendChild(valuesEl);
  return wrap;
}

function renderExtraPropertiesSection(subject, schema, triples, prefixes, visited) {
  const extra = extraTriplesFor(subject, schema, triples);
  if (extra.length === 0) return null;

  const byPred = groupByPredicate(extra);
  const details = document.createElement('details');
  details.className = 'extra-properties';
  const summary = document.createElement('summary');
  summary.textContent = 'Additional properties (' + byPred.size + ')';
  details.appendChild(summary);

  const body = document.createElement('div');
  body.className = 'extra-properties-body';
  byPred.forEach((group, pred) => {
    body.appendChild(renderGenericFieldGroup(pred, group, triples, prefixes, visited));
  });
  details.appendChild(body);
  return details;
}

function renderGenericResourceCard(subject, triples, prefixes, visited) {
  if (visited.has(subject)) {
    const already = document.createElement('div');
    already.className = 'already-shown';
    already.textContent = '(already shown above \u2014 ' + subject + ')';
    return already;
  }
  const nextVisited = new Set(visited);
  nextVisited.add(subject);

  const details = document.createElement('details');
  details.className = 'card generic-card';
  details.open = false;
  details.dataset.cardId = 'card-' + (cardIdCounter++);

  const types = [...new Set(
    triples.filter(t => t.s === subject && t.p === RDF_TYPE && t.o.type === 'iri').map(t => t.o.value)
  )];

  const summary = document.createElement('summary');
  const titleSpan = document.createElement('span');
  titleSpan.textContent = types.length
    ? types.map(t => describeIri(t, prefixes).compact).join(', ')
    : 'Resource';
  summary.appendChild(titleSpan);
  if (!subject.startsWith('_:')) {
    const subjEl = document.createElement('span');
    subjEl.className = 'subject-uri';
    subjEl.textContent = subject;
    summary.appendChild(subjEl);
  }
  details.appendChild(summary);

  const body = document.createElement('div');
  body.className = 'card-body';
  const own = triples.filter(t => t.s === subject && t.p !== RDF_TYPE);
  if (own.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-placeholder';
    empty.textContent = 'No further data for this resource.';
    body.appendChild(empty);
  } else {
    groupByPredicate(own).forEach((group, pred) => {
      body.appendChild(renderGenericFieldGroup(pred, group, triples, prefixes, nextVisited));
    });
  }
  details.appendChild(body);
  return details;
}

let cardIdCounter = 0;

function renderFieldGroup(prop, subject, triples, prefixes, visited) {
  const matches = triples.filter(t => t.s === subject && t.p === prop.path);

  if (prop.nestedSchemaId) {
    const nestedSchema = SCHEMAS[prop.nestedSchemaId];
    const objectMatches = matches.filter(t => t.o.type === 'iri' || t.o.type === 'bnode');

    if (objectMatches.length === 0) {
      if (!prop.minCount) return null;
      const wrap = document.createElement('div');
      wrap.className = 'field-group nested-group';
      const label = document.createElement('div');
      label.className = 'field-label';
      label.textContent = prop.label;
      wrap.appendChild(label);
      const empty = document.createElement('div');
      empty.className = 'empty-placeholder required';
      empty.textContent = 'No ' + nestedSchema.label.toLowerCase() + ' provided';
      wrap.appendChild(empty);
      return wrap;
    }

    const wrap = document.createElement('div');
    wrap.className = 'field-group nested-group';
    const label = document.createElement('div');
    label.className = 'field-label';
    label.textContent = prop.label + ' (' + objectMatches.length + ')';
    wrap.appendChild(label);

    const cardsEl = document.createElement('div');
    cardsEl.className = 'cards';
    objectMatches.forEach(t => {
      const card = renderResourceCard(t.o.value, nestedSchema, triples, false, prefixes, visited);
      cardsEl.appendChild(card);
    });
    wrap.appendChild(cardsEl);
    return wrap;
  }

  // simple (literal/IRI) field
  if (matches.length === 0) {
    if (!prop.minCount) return null;
    const wrap = document.createElement('div');
    wrap.className = 'field-group';
    const label = document.createElement('div');
    label.className = 'field-label';
    label.textContent = prop.label;
    wrap.appendChild(label);
    const empty = document.createElement('div');
    empty.className = 'empty-placeholder required';
    empty.textContent = 'Not provided';
    wrap.appendChild(empty);
    return wrap;
  }

  const wrap = document.createElement('div');
  wrap.className = 'field-group';
  const label = document.createElement('div');
  label.className = 'field-label';
  label.textContent = prop.label;
  wrap.appendChild(label);

  const valuesEl = document.createElement('div');
  valuesEl.className = 'field-values';
  matches.forEach(t => valuesEl.appendChild(renderValueRow(t.o, prop)));
  wrap.appendChild(valuesEl);
  return wrap;
}

function renderResourceCard(subject, schema, triples, isRoot, prefixes, visited) {
  countBySchema(schema);

  if (!isRoot && visited.has(subject)) {
    const already = document.createElement('div');
    already.className = 'already-shown';
    already.textContent = '(already shown above \u2014 ' + subject + ')';
    return already;
  }
  const nextVisited = new Set(visited);
  nextVisited.add(subject);

  if (isRoot) {
    const card = document.createElement('div');
    card.className = 'resource-card';
    const heading = document.createElement('div');
    heading.className = 'resource-heading';
    const typeLabel = document.createElement('span');
    typeLabel.className = 'type-label';
    typeLabel.textContent = schema.label;
    heading.appendChild(typeLabel);
    appendTypeBadges(heading, subject, triples, prefixes, schema.targetClass);
    if (!subject.startsWith('_:')) {
      const subjEl = document.createElement('span');
      subjEl.className = 'subject-uri';
      subjEl.textContent = subject;
      heading.appendChild(subjEl);
    }
    card.appendChild(heading);
    appendFieldGroups(card, schema, subject, triples, prefixes, nextVisited);
    const extra = renderExtraPropertiesSection(subject, schema, triples, prefixes, nextVisited);
    if (extra) card.appendChild(extra);
    return card;
  }

  const details = document.createElement('details');
  details.className = 'card';
  details.open = true;
  details.dataset.cardId = 'card-' + (cardIdCounter++);

  const summary = document.createElement('summary');
  const titleSpan = document.createElement('span');
  titleSpan.textContent = schema.label;
  summary.appendChild(titleSpan);
  appendTypeBadges(summary, subject, triples, prefixes, schema.targetClass);
  if (!subject.startsWith('_:')) {
    const subjEl = document.createElement('span');
    subjEl.className = 'subject-uri';
    subjEl.textContent = subject;
    summary.appendChild(subjEl);
  }
  details.appendChild(summary);

  const body = document.createElement('div');
  body.className = 'card-body';
  appendFieldGroups(body, schema, subject, triples, prefixes, nextVisited);
  const extra = renderExtraPropertiesSection(subject, schema, triples, prefixes, nextVisited);
  if (extra) body.appendChild(extra);
  details.appendChild(body);

  return details;
}

function extraTypesFor(subject, triples, excludeClass) {
  return [...new Set(
    triples
      .filter(t => t.s === subject && t.p === RDF_TYPE && t.o.type === 'iri' && t.o.value !== excludeClass)
      .map(t => t.o.value)
  )];
}

function appendTypeBadges(container, subject, triples, prefixes, excludeClass) {
  extraTypesFor(subject, triples, excludeClass).forEach(typeIri => {
    const badge = document.createElement('a');
    badge.className = 'type-badge';
    badge.href = typeIri;
    badge.target = '_blank';
    badge.rel = 'noopener noreferrer';
    badge.textContent = describeIri(typeIri, prefixes).compact;
    badge.title = typeIri;
    container.appendChild(badge);
  });
}

function appendFieldGroups(container, schema, subject, triples, prefixes, visited) {
  let anyRendered = false;
  schema.properties.forEach(prop => {
    const el = renderFieldGroup(prop, subject, triples, prefixes, visited);
    if (el) {
      container.appendChild(el);
      anyRendered = true;
    }
  });
  if (!anyRendered) {
    const empty = document.createElement('p');
    empty.className = 'empty-placeholder';
    empty.textContent = 'No data for this resource.';
    container.appendChild(empty);
  }
}

let statCounts = {};

function countBySchema(schema) {
  statCounts[schema.label] = (statCounts[schema.label] || 0) + 1;
}

function renderSummaryStats(container) {
  const keys = Object.keys(statCounts);
  if (keys.length === 0) return;
  const strip = document.createElement('div');
  strip.className = 'summary-stats';
  keys.forEach(label => {
    const chip = document.createElement('span');
    chip.className = 'stat-chip';
    const strong = document.createElement('strong');
    strong.textContent = String(statCounts[label]);
    chip.appendChild(strong);
    chip.appendChild(document.createTextNode(' ' + label + (statCounts[label] === 1 ? '' : 's')));
    strip.appendChild(chip);
  });
  container.appendChild(strip);
}

// ---------------------------------------------------------------------
// Top-level: find root subjects, offer a picker if more than one,
// render the chosen one, and show a raw-source panel underneath.
// ---------------------------------------------------------------------

let currentTriples = [];
let currentPrefixes = {};
let currentRoots = [];
let currentSourceLabel = '';
let currentRawText = '';

function findRootSubjects(triples, targetClass) {
  if (!targetClass) return [];
  const subjects = triples
    .filter(t => t.p === RDF_TYPE && t.o.type === 'iri' && t.o.value === targetClass)
    .map(t => t.s);
  return [...new Set(subjects)];
}

function collectTypeCounts(triples) {
  const bySubject = new Map(); // type IRI -> Set(subjects)
  triples
    .filter(t => t.p === RDF_TYPE && t.o.type === 'iri')
    .forEach(t => {
      if (!bySubject.has(t.o.value)) bySubject.set(t.o.value, new Set());
      bySubject.get(t.o.value).add(t.s);
    });
  return [...bySubject.entries()]
    .map(([type, subs]) => ({ type, subjects: [...subs] }))
    .sort((a, b) => b.subjects.length - a.subjects.length);
}

function renderGenericTypeBrowser(container, triples, prefixes, targetClass) {
  const types = collectTypeCounts(triples);
  const wrap = document.createElement('div');
  wrap.className = 'generic-browser';

  if (types.length === 0) {
    wrap.appendChild(renderPlaceholder(
      'No resource of type <' + targetClass + '> was found, and the file has no typed resources at all to fall back on.'
    ));
    container.appendChild(wrap);
    return;
  }

  const intro = document.createElement('p');
  intro.className = 'hint generic-browser-intro';
  intro.textContent = 'No resource of type <' + targetClass + '> was found, but this file does contain:';
  wrap.appendChild(intro);

  const chipRow = document.createElement('div');
  chipRow.className = 'type-chip-row';
  types.forEach(({ type, subjects }) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'type-chip';
    chip.textContent = subjects.length + ' \u00d7 ' + describeIri(type, prefixes).compact;
    chip.title = type;
    chip.addEventListener('click', () => renderGenericTypeResults(wrap, subjects, triples, prefixes, type));
    chipRow.appendChild(chip);
  });
  wrap.appendChild(chipRow);
  container.appendChild(wrap);
}

function renderGenericTypeResults(container, subjects, triples, prefixes, type) {
  Array.from(container.querySelectorAll('.generic-type-results')).forEach(el => el.remove());
  const results = document.createElement('div');
  results.className = 'generic-type-results';
  const heading = document.createElement('p');
  heading.className = 'hint';
  heading.textContent = 'Showing ' + subjects.length + ' resource' + (subjects.length === 1 ? '' : 's') +
    ' of type ' + describeIri(type, prefixes).compact + ' (unshaped \u2014 not verified against the SHACL shape):';
  results.appendChild(heading);
  const cardsEl = document.createElement('div');
  cardsEl.className = 'cards generic-cards';
  const visited = new Set();
  subjects.forEach(subj => cardsEl.appendChild(renderGenericResourceCard(subj, triples, prefixes, visited)));
  results.appendChild(cardsEl);
  container.appendChild(results);
}

function renderViewer() {
  cardIdCounter = 0;
  statCounts = {};

  const root = document.getElementById('viewer-root');
  root.innerHTML = '';

  const rootSchema = SCHEMAS[ROOT_ID];
  if (currentRoots.length === 0) {
    renderGenericTypeBrowser(root, currentTriples, currentPrefixes, rootSchema.targetClass || rootSchema.shapeName);
    return;
  }

  if (currentRoots.length > 1) {
    const picker = document.createElement('div');
    picker.className = 'resource-picker';
    const label = document.createElement('span');
    label.textContent = 'Found ' + currentRoots.length + ' ' + rootSchema.label + ' resources — viewing:';
    picker.appendChild(label);
    const select = document.createElement('select');
    currentRoots.forEach((subj, i) => {
      const opt = document.createElement('option');
      opt.value = String(i);
      opt.textContent = subj;
      select.appendChild(opt);
    });
    select.addEventListener('change', () => {
      renderChosenResource(currentRoots[Number(select.value)]);
    });
    picker.appendChild(select);
    root.appendChild(picker);
  }

  renderChosenResource(currentRoots[0]);
}

function renderChosenResource(subject) {
  cardIdCounter = 0;
  statCounts = {};

  const root = document.getElementById('viewer-root');
  // remove any previously rendered resource-card / stats / raw-source, keep the picker if present
  Array.from(root.querySelectorAll('.resource-card, .summary-stats, .raw-source')).forEach(el => el.remove());

  const rootSchema = SCHEMAS[ROOT_ID];
  const card = renderResourceCard(subject, rootSchema, currentTriples, true, currentPrefixes, new Set());

  const statsEl = document.createElement('div');
  renderSummaryStats(statsEl);
  if (statsEl.firstChild) root.insertBefore(statsEl.firstChild, root.firstChild === card ? card : null);

  root.appendChild(card);

  if (currentRawText) {
    const raw = document.createElement('details');
    raw.className = 'raw-source';
    const summary = document.createElement('summary');
    summary.textContent = 'View raw Turtle source' + (currentSourceLabel ? ' (' + currentSourceLabel + ')' : '');
    raw.appendChild(summary);
    const pre = document.createElement('pre');
    pre.textContent = currentRawText;
    raw.appendChild(pre);
    root.appendChild(raw);
  }
}

function renderPlaceholder(message) {
  const div = document.createElement('div');
  div.className = 'placeholder-state';
  const icon = document.createElement('div');
  icon.className = 'icon';
  icon.textContent = '\u25C6';
  div.appendChild(icon);
  const p = document.createElement('p');
  p.textContent = message;
  div.appendChild(p);
  return div;
}

function showEmptyState() {
  const root = document.getElementById('viewer-root');
  root.innerHTML = '';
  root.appendChild(renderPlaceholder('Load a Turtle file above to visualize it.'));
}

function setStatus(message, kind) {
  const el = document.getElementById('load-status');
  el.textContent = message || '';
  el.className = 'load-status' + (kind ? ' ' + kind : '');
}

function processTurtleText(text, sourceLabel) {
  currentRawText = text;
  currentSourceLabel = sourceLabel;
  try {
    const parsed = parseTurtle(text);
    currentTriples = parsed.triples;
    currentPrefixes = parsed.prefixes;
  } catch (e) {
    setStatus('Could not parse ' + sourceLabel + ' as Turtle: ' + e.message, 'error');
    currentTriples = [];
    currentPrefixes = {};
    currentRoots = [];
    showEmptyState();
    return;
  }
  const rootSchema = SCHEMAS[ROOT_ID];
  currentRoots = findRootSubjects(currentTriples, rootSchema.targetClass);
  if (currentRoots.length === 0) {
    setStatus('Parsed ' + sourceLabel + ', but found no resource of type <' + rootSchema.targetClass + '>.', 'error');
  } else {
    setStatus('Loaded ' + sourceLabel + ' \u2014 ' + currentRoots.length +
      (currentRoots.length === 1 ? ' resource' : ' resources') + ' found.', 'success');
  }
  renderViewer();
}

// ---------------------------------------------------------------------
// Loaders: URL fetch (with GitHub raw-link auto-conversion), file
// upload, and pasted text.
// ---------------------------------------------------------------------

function toRawGithubUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname === 'github.com' && u.pathname.includes('/blob/')) {
      const newPath = u.pathname.replace('/blob/', '/');
      return 'https://raw.githubusercontent.com' + newPath + u.search.replace(/[?&]?raw=true/, '');
    }
  } catch (e) {
    // not a valid URL at all — let the caller's own validation handle it
  }
  return url;
}

function loadFromUrl() {
  const input = document.getElementById('ttl-url');
  let url = input.value.trim();
  if (!url) {
    setStatus('Enter a URL first.', 'error');
    return;
  }
  const converted = toRawGithubUrl(url);
  const wasConverted = converted !== url;
  url = converted;
  if (wasConverted) input.value = url;

  setStatus((wasConverted ? 'Converted to a raw file link. ' : '') + 'Fetching\u2026', 'loading');

  fetch(url)
    .then(resp => {
      if (!resp.ok) throw new Error('HTTP ' + resp.status + ' ' + resp.statusText);
      return resp.text();
    })
    .then(text => processTurtleText(text, 'from URL'))
    .catch(err => {
      setStatus(
        'Could not fetch that URL (' + err.message + '). The host may not allow cross-origin requests from a local file — try "Upload file" or "Paste Turtle" instead.',
        'error'
      );
    });
}

function loadFromFile(event) {
  const file = event.target.files[0];
  if (!file) return;
  setStatus('Reading ' + file.name + '\u2026', 'loading');
  const reader = new FileReader();
  reader.onload = () => processTurtleText(reader.result, '"' + file.name + '"');
  reader.onerror = () => setStatus('Could not read that file.', 'error');
  reader.readAsText(file);
}

function loadFromPaste() {
  const text = document.getElementById('ttl-paste').value;
  if (!text.trim()) {
    setStatus('Paste some Turtle content first.', 'error');
    return;
  }
  processTurtleText(text, 'from pasted text');
}

function switchLoaderTab(tab) {
  document.querySelectorAll('.loader-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  document.querySelectorAll('.loader-panel').forEach(panel => {
    panel.classList.toggle('hidden', panel.dataset.panel !== tab);
  });
}

function getQueryParam(name) {
  try {
    return new URLSearchParams(window.location.search).get(name);
  } catch (e) {
    return null;
  }
}

function initViewer() {
  showEmptyState();
  const urlInput = document.getElementById('ttl-url');

  // A ?url=... on the page's own address (e.g. a link someone shared:
  // https://your-viewer.example/?url=https://raw.githubusercontent.com/...)
  // takes priority over any URL baked in at generation time, since it
  // reflects what this specific visit is meant to show.
  const queryUrl = getQueryParam('url');
  if (queryUrl && urlInput) {
    urlInput.value = queryUrl;
  }

  if (urlInput && urlInput.value.trim()) {
    loadFromUrl();
  }
}
