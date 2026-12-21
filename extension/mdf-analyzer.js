/**
 * Diagnostics for fldigi macro definition (.mdf) files.
 *
 * This module deliberately has NO dependency on the vscode API so it can be
 * unit tested directly with node. `extension.js` adapts its output to
 * vscode.Diagnostic objects.
 *
 * Every rule here mirrors a specific behaviour in fldigi's
 * MACROTEXT::loadMacros() / expandMacro() (src/misc/macros.cxx), or in
 * get_tx_char() (src/dialogs/fl_digi.cxx) for '^' sequences. The point is
 * to surface failures that fldigi itself handles silently -- it will happily
 * load a broken file, drop macros, or overwrite your macro file with defaults
 * and never say a word.
 *
 * One rule (E012) is stricter than fldigi itself: fldigi treats "extended" in
 * the header as optional and falls back to a legacy compatibility mode when
 * it's absent. This project requires it unconditionally, since that legacy
 * mode silently relocates macros and, for indices 46-47, writes past the end
 * of fldigi's fixed-size macro array.
 */

'use strict';

/**
 * @typedef {'error'|'warning'|'info'} Severity
 */

/**
 * @typedef {object} Finding
 * @property {number} line       Zero-based line number.
 * @property {number} startCol   Zero-based start column.
 * @property {number} endCol     Zero-based end column (exclusive).
 * @property {Severity} severity
 * @property {string} code       Stable rule id, e.g. 'E002'.
 * @property {string} message
 */

/**
 * @typedef {object} TagData
 * @property {string[]} immediate
 * @property {string[]} inline
 * @property {string[]} delayed
 * @property {string[]} datetime
 * @property {string[]} fltkSymbols
 * @property {string[]} modems
 * @property {number} [maxMacros]
 */

/** fldigi: MAXMACROS = MAXKEYROWS(4) * NUMMACKEYS(12) */
const DEFAULT_MAX_MACROS = 48;

/** The magic first line. Matched with plain find() => case-sensitive. */
const HEADER_PREFIX = '//fldigi macro definition file';

/**
 * Tags handled by dedicated grammar/parse rules rather than the tag tables.
 * '#' is the <#comment> shorthand; EXEC/'/EXEC' bracket a shell block.
 */
const STRUCTURAL_TAGS = new Set(['COMMENT', 'EXEC', '/EXEC']);

/**
 * Faithful reimplementation of C's atoi() for the subset fldigi relies on:
 * skip leading whitespace, optional sign, consume digits, stop at the first
 * non-digit, and return 0 when no digits are present at all.
 *
 * This matters because fldigi calls atoi(&mLine[3]) with no validation, so
 * "/$ abc label" silently yields macro number 0 and clobbers macro 0.
 *
 * @param {string} s
 * @returns {number}
 */
function atoi(s) {
  const m = /^[ \t\n\r\f\v]*([+-]?)(\d*)/.exec(s);
  if (!m || m[2] === '') return 0;
  const n = parseInt(m[2], 10);
  return m[1] === '-' ? -n : n;
}

/**
 * Build a case-insensitive lookup set. fldigi matches tag names with ufind(),
 * which uppercases both operands, so tag names are case-insensitive.
 *
 * @param {TagData} tagData
 * @returns {{immediate:Set<string>, inline:Set<string>, delayed:Set<string>}}
 */
function buildTagSets(tagData) {
  const up = (/** @type {string[]} */ xs) => new Set(xs.map((x) => x.toUpperCase()));
  return {
    immediate: up([...tagData.immediate, ...tagData.datetime]),
    inline: up(tagData.inline),
    delayed: up(tagData.delayed),
  };
}

/**
 * Longest-first FLTK symbol list, so '->|' is tested before '->'.
 * @param {string[]} symbols
 * @returns {string[]}
 */
function orderedSymbols(symbols) {
  return [...symbols].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

/**
 * Validate the symbol portion of a macro button label.
 *
 * fldigi passes the label straight to FLTK. FLTK reads '@' as introducing a
 * symbol, optionally preceded by formatting characters in a fixed order, and
 * '@@' as an escaped literal at-sign.
 *
 * @param {string} label       Label text (everything after "/$ n ").
 * @param {number} lineNo
 * @param {number} labelStart  Column where the label begins.
 * @param {string[]} symbols
 * @param {Finding[]} out
 */
function checkLabelSymbols(label, lineNo, labelStart, symbols, out) {
  const ordered = orderedSymbols(symbols);
  for (let i = 0; i < label.length; i++) {
    if (label[i] !== '@') continue;
    if (label[i + 1] === '@') { i++; continue; } // '@@' escape

    const rest = label.slice(i + 1);
    // Formatting prefix, in the order FLTK mandates:
    //   '#' square scaling | +/-[1-9] size | '$' hflip / '%' vflip | rotation
    const fmt = /^(?:#)?(?:[+-][1-9])?(?:[$%])?(?:0\d{4}|\d)?/.exec(rest);
    const fmtLen = fmt ? fmt[0].length : 0;
    const after = rest.slice(fmtLen);

    const matched = ordered.find((s) => after.startsWith(s));
    if (matched) {
      i += fmtLen + matched.length;
      continue;
    }

    // Unrecognised: report through to the next whitespace.
    const wsRel = rest.search(/\s/);
    const tokenLen = 1 + (wsRel === -1 ? rest.length : wsRel);
    out.push({
      line: lineNo,
      startCol: labelStart + i,
      endCol: labelStart + i + tokenLen,
      severity: 'error',
      code: 'E010',
      message:
        `Unrecognized FLTK label symbol. FLTK draws '@' as a symbol; use '@@' ` +
        `for a literal at-sign, or one of: @> @>> @>| @|| @-> @<- @circle @square ...`,
    });
    i += tokenLen - 1;
  }
}

/**
 * Analyze a .mdf document.
 *
 * @param {string} text  Full document text.
 * @param {TagData} tagData  Contents of data/fldigi-tags.json.
 * @returns {Finding[]}
 */
function analyze(text, tagData) {
  /** @type {Finding[]} */
  const out = [];
  const lines = text.split(/\r?\n/);
  const maxMacros = tagData.maxMacros || DEFAULT_MAX_MACROS;
  const tagSets = buildTagSets(tagData);
  const symbols = tagData.fltkSymbols || [];

  // ---- header -----------------------------------------------------------
  // loadMacros() reads line 1 and bails with -2 unless it starts with the
  // magic string. Nothing loads at all -- this is a hard failure.
  const first = lines[0] !== undefined ? lines[0] : '';
  if (!first.startsWith(HEADER_PREFIX)) {
    out.push({
      line: 0,
      startCol: 0,
      endCol: Math.max(first.length, 1),
      severity: 'error',
      code: 'E001',
      message:
        `Missing or malformed header. The first line must begin with ` +
        `"${HEADER_PREFIX}" (case-sensitive) or fldigi loads no macros at all.`,
    });
  }

  // fldigi itself treats "extended" as optional and falls back to a legacy
  // "convert" mode when it's missing (see the E011 check below). This project
  // requires it unconditionally: convert mode silently relocates every macro
  // above index 9, and for indices 46/47 writes past the end of fldigi's
  // fixed-size macro array. There is no reason to author a new file without it.
  const convert = first.startsWith(HEADER_PREFIX) && !first.includes('extended');
  if (convert) {
    out.push({
      line: 0,
      startCol: 0,
      endCol: Math.max(first.length, 1),
      severity: 'error',
      code: 'E012',
      message:
        `Header must include "extended". Without it, fldigi loads this file in ` +
        `legacy convert mode and shifts every macro number above 9 by +2, which ` +
        `silently relocates macros 10-45 and corrupts memory for macros 46-47 ` +
        `(see the error on that line, if present). Add "extended" to line 1.`,
    });
  }

  // ---- body -------------------------------------------------------------
  /** @type {Map<number, number>} first line each macro index was defined on */
  const seenIndex = new Map();
  /** @type {number|null} macro number from the most recent "// Macro # N" */
  let commentMacroNo = null;
  let commentMacroLine = -1;
  let sawAnyDefinition = false;

  let inExec = false;
  let execStartLine = -1;
  let execStartCol = -1;

  for (let n = 1; n < lines.length; n++) {
    const line = lines[n];

    // --- EXEC block state ------------------------------------------------
    // <EXEC> opens via ufind() => case-insensitive.
    // </EXEC> is located with plain find() => MUST be uppercase.
    if (inExec) {
      const close = line.indexOf('</EXEC>');
      if (close !== -1) {
        inExec = false;
      } else {
        const wrongCase = /<\/exec>/i.exec(line);
        if (wrongCase && wrongCase[0] !== '</EXEC>') {
          out.push({
            line: n,
            startCol: wrongCase.index,
            endCol: wrongCase.index + wrongCase[0].length,
            severity: 'error',
            code: 'E008',
            message:
              `'</EXEC>' must be uppercase. fldigi locates the closing tag with a ` +
              `case-sensitive search, so '${wrongCase[0]}' will not close the block.`,
          });
        }
      }
      continue; // EXEC body is shell text; don't tag-check it
    }

    if (!line.length) continue;
    if (line.startsWith('//')) {
      const m = /^\/\/\s*Macro\s*#\s*(\d+)/i.exec(line);
      if (m) {
        commentMacroNo = parseInt(m[1], 10);
        commentMacroLine = n;
      }
      continue; // only '//' at column 0 is a comment
    }

    // --- macro definition line -------------------------------------------
    if (line.startsWith('/$')) {
      sawAnyDefinition = true;
      // fldigi: idx = mLine.find(" ", 3)
      const idx = line.indexOf(' ', 3);
      if (idx === -1) {
        out.push({
          line: n,
          startCol: 0,
          endCol: line.length,
          severity: 'error',
          code: 'E003',
          message:
            `Malformed macro definition: no space after the macro number. fldigi ` +
            `ignores this line entirely, and the following text is appended to the ` +
            `previous macro. Add a trailing space (e.g. "${line} ").`,
        });
        continue;
      }

      const numText = line.slice(3);
      const parsed = atoi(numText);
      if (!/^\s*[+-]?\d/.test(numText)) {
        out.push({
          line: n,
          startCol: 3,
          endCol: idx,
          severity: 'error',
          code: 'E004',
          message:
            `Macro number is not numeric. fldigi parses it with atoi(), which ` +
            `yields 0 here, silently overwriting macro 0.`,
        });
      }

      if (parsed < 0 || parsed > maxMacros - 1) {
        out.push({
          line: n,
          startCol: 3,
          endCol: idx,
          severity: 'error',
          code: 'E002',
          message:
            `Macro number ${parsed} is outside 0-${maxMacros - 1}. fldigi aborts the ` +
            `entire load here (break, not skip), so this macro AND every macro ` +
            `after it are silently discarded.`,
        });
      } else if (convert && parsed > maxMacros - 3) {
        // Range is checked before the +2 convert shift, so 46/47 become 48/49
        // and write past the end of name[]/text[]. Fires alongside E012.
        out.push({
          line: n,
          startCol: 3,
          endCol: idx,
          severity: 'error',
          code: 'E011',
          message:
            `Macro number ${parsed} becomes ${parsed + 2} under legacy convert mode, ` +
            `past the end of fldigi's ${maxMacros}-entry array. Add "extended" to line 1.`,
        });
      } else {
        const prev = seenIndex.get(parsed);
        if (prev !== undefined) {
          out.push({
            line: n,
            startCol: 3,
            endCol: idx,
            severity: 'warning',
            code: 'W001',
            message:
              `Macro ${parsed} is already defined on line ${prev + 1}. fldigi replaces ` +
              `the label but CONCATENATES the body onto the earlier definition.`,
          });
        } else {
          seenIndex.set(parsed, n);
        }
      }

      // "// Macro # N" convention is N == index + 1. fldigi ignores the
      // comment entirely, but a mismatch means hand-editing has drifted.
      if (commentMacroNo !== null && commentMacroLine === n - 1) {
        if (commentMacroNo !== parsed + 1) {
          out.push({
            line: commentMacroLine,
            startCol: 0,
            endCol: lines[commentMacroLine].length,
            severity: 'info',
            code: 'W004',
            message:
              `Comment says "Macro # ${commentMacroNo}" but the definition below is ` +
              `macro ${parsed} (expected "Macro # ${parsed + 1}"). Cosmetic only -- ` +
              `fldigi ignores this comment.`,
          });
        }
        commentMacroNo = null;
      }

      checkLabelSymbols(line.slice(idx + 1), n, idx + 1, symbols, out);
      continue;
    }

    // --- macro body line -------------------------------------------------
    if (!sawAnyDefinition) {
      out.push({
        line: n,
        startCol: 0,
        endCol: line.length,
        severity: 'warning',
        code: 'W007',
        message:
          `Body text before any "/$" definition is appended to macro 0, because ` +
          `fldigi initialises its macro counter to 0.`,
      });
    }

    checkEscapes(line, n, out);
    checkTags(line, n, tagSets, out, (open, col) => {
      inExec = true;
      execStartLine = n;
      execStartCol = col;
    });
  }

  if (inExec) {
    out.push({
      line: execStartLine,
      startCol: execStartCol,
      endCol: execStartCol + 6,
      severity: 'error',
      code: 'E007',
      message: `'<EXEC>' is never closed. Add a matching uppercase '</EXEC>'.`,
    });
  }

  // ---- whole-macro rules -------------------------------------------------
  const modems = new Set((tagData.modems || []).map((m) => m.toUpperCase()));
  for (const body of collectBodies(lines, out)) {
    checkMacroBody(body, tagSets, modems, out);
  }

  return out;
}

/**
 * What get_tx_char() does with each '^' sequence, and the tag that is the
 * documented way to get it. Case matters: '^l' and '^c' are ordinary text.
 * @type {Record<string, {effect: string, tag?: string}>}
 */
const CARET_CONTROLS = {
  a: { effect: 'send avatar', tag: '<AVATAR>' },
  A: { effect: 'send avatar', tag: '<AVATAR>' },
  i: { effect: 'send image', tag: '<IMAGE:file>' },
  I: { effect: 'send image', tag: '<IMAGE:file>' },
  p: { effect: 'pause transmit text', tag: '<PAUSE>' },
  P: { effect: 'pause transmit text', tag: '<PAUSE>' },
  r: { effect: 'end transmission', tag: '<RX>' },
  R: { effect: 'end transmission', tag: '<RX>' },
  L: { effect: 'log the QSO', tag: '<LNW>' },
  C: { effect: 'clear the QSO fields', tag: '<CLRLOG>' },
  '!': { effect: 'run the next queued <!...> command' },
};

/**
 * One macro body as fldigi holds it in memory: source lines joined, with only
 * the last '\n' marker on each line turned into a newline.
 *
 * @typedef {object} MacroBody
 * @property {string} text
 * @property {{line:number, col:number}[]} pos  Source position of each character.
 */

/**
 * Rebuild macro bodies the way loadMacros() does, and report comment lines
 * that fall between two body lines of the same macro (W013).
 *
 * @param {string[]} lines
 * @param {Finding[]} out
 * @returns {MacroBody[]}
 */
function collectBodies(lines, out) {
  /** @type {Map<number, MacroBody>} */
  const bodies = new Map();
  let current = 0; // fldigi initialises its macro counter to 0
  let sawBody = false;
  /** @type {number[]} comment lines seen since the last body line */
  let comments = [];

  for (let n = 1; n < lines.length; n++) {
    const line = lines[n];
    if (!line.length) continue;
    if (line.startsWith('//')) {
      if (sawBody) comments.push(n);
      continue;
    }
    if (line.startsWith('/$')) {
      sawBody = false;
      comments = [];
      // With no space after the number the line is ignored (E003).
      if (line.indexOf(' ', 3) !== -1) current = atoi(line.slice(3));
      continue;
    }

    for (const c of comments) {
      out.push({
        line: c,
        startCol: 0,
        endCol: lines[c].length,
        severity: 'info',
        code: 'W013',
        message:
          `Comment line inside a macro body. fldigi drops every line that starts ` +
          `with '//', so this is not sent. If it is meant as text, start the line ` +
          `with something else.`,
      });
    }
    comments = [];
    sawBody = true;

    let body = bodies.get(current);
    if (!body) {
      body = { text: '', pos: [] };
      bodies.set(current, body);
    }
    const marker = line.lastIndexOf('\\n');
    const kept = marker === -1 ? line.length : marker;
    for (let col = 0; col < kept; col++) body.pos.push({ line: n, col });
    body.text += line.slice(0, kept);
    if (marker !== -1) {
      body.pos.push({ line: n, col: marker });
      body.text += '\n';
    }
  }
  return [...bodies.values()];
}

/**
 * Rules that need a whole macro at once: W009-W012 and W014.
 *
 * @param {MacroBody} body
 * @param {{immediate:Set<string>, inline:Set<string>, delayed:Set<string>}} tagSets
 * @param {Set<string>} modems  Uppercased modem names.
 * @param {Finding[]} out
 */
function checkMacroBody(body, tagSets, modems, out) {
  const { text, pos } = body;
  /** @type {(from:number, to:number, sev:Severity, code:string, msg:string)=>void} */
  const add = (from, to, severity, code, message) => {
    // A range that crosses source lines is trimmed to its first line.
    let last = from;
    while (last + 1 < to && pos[last + 1].line === pos[from].line) last++;
    out.push({
      line: pos[from].line,
      startCol: pos[from].col,
      endCol: pos[last].col + 1,
      severity,
      code,
      message,
    });
  };

  /** @type {[number, number][]} every <RX> and '^r', in order */
  const rx = [];
  /** @type {[number, number]|null} */
  let get = null;
  let transmits = false;
  // <MODEM:> acts while the macro is expanded, before any text is sent, so the
  // last one decides the starting mode. <!MODEM:> acts where it stands.
  // <@MODEM:> acts after the switch to receive and cannot affect this text.
  let startsInHell = false;
  /** @type {{at:number, hell:boolean}[]} */
  const modeChanges = [];
  /** @type {[number, number][]} runs of characters Hell fonts cannot draw */
  const unprintable = [];

  for (let i = 0; i < text.length; i++) {
    const c = text[i];

    if (c === '<') {
      const tag = /^<([!@]?)([^:>]*)(?::([^>]*))?>/.exec(text.slice(i));
      if (tag) {
        const end = i + tag[0].length;
        const name = tag[2].toUpperCase();
        if (!tag[1] && name === 'EXEC') {
          const close = text.indexOf('</EXEC>', end);
          if (close === -1) break; // E007/E008 already cover this
          i = close + '</EXEC>'.length - 1;
          continue;
        }
        const sets =
          tag[1] === '!' ? tagSets.inline : tag[1] === '@' ? tagSets.delayed : tagSets.immediate;
        if (sets.has(name) || STRUCTURAL_TAGS.has(name) || name.startsWith('#')) {
          if (!tag[1]) {
            if (name === 'RX') rx.push([i, end]);
            if (name === 'GET') get = get || [i, end];
            if (name === 'TX' || name === 'TX/RX' || name === 'RX') transmits = true;
          }
          if (name === 'MODEM' && tag[1] !== '@') {
            const modem = (tag[3] || '').split(':')[0].toUpperCase();
            if (modems.has(modem)) {
              // The FSK Hell modes are named FSKH245 and FSKH105.
              const hell = /HELL|^FSKH/.test(modem);
              if (tag[1] === '!') modeChanges.push({ at: i, hell });
              else startsInHell = hell;
            }
          }
          i = end - 1;
          continue;
        }
        // An unknown tag is sent as literal text, so keep scanning inside it.
      }
    }

    if (c === '^') {
      const next = text[i + 1];
      // '^^' is literal, except that expandMacro() still finds the '^r' in '^^r'.
      if (next === '^' && text[i + 2] !== 'r') { i++; continue; }
      const control = next === undefined ? undefined : CARET_CONTROLS[next];
      if (!control) continue;

      if (next === 'i' || next === 'I') {
        const close = text[i + 2] === '[' ? text.indexOf(']', i + 3) : -1;
        if (close === -1) {
          const why =
            text[i + 2] === '['
              ? `has no closing ']', so fldigi consumes the rest of the text as a file name`
              : `is not followed by '[', so fldigi discards the next character and sends nothing`;
          add(i, i + 2, 'warning', 'W010', `Image sequence '^${next}' ${why}. Use <IMAGE:file>.`);
          i++;
          continue;
        }
      }

      const hint = control.tag
        ? `Use ${control.tag} if that is intended.`
        : `Queued tags add it themselves; do not type it.`;
      add(
        i, i + 2, 'warning', 'W009',
        `'^${next}' is an fldigi control sequence (${control.effect}) and will not be sent as text. ${hint}`
      );
      if (next === 'r') rx.push([i, i + 2]);
      i++;
      continue;
    }

    if (c !== '\n' && (c < ' ' || c > '~')) {
      const run = unprintable[unprintable.length - 1];
      if (run && run[1] === i && pos[i].line === pos[i - 1].line) run[1] = i + 1;
      else unprintable.push([i, i + 1]);
    }
  }

  for (const [from, to] of rx.slice(1)) {
    add(
      from, to, 'warning', 'W011',
      `More than one <RX> or '^r' in this macro. fldigi moves only the first one to the ` +
        `end; this one stays here and ends the transmission, so text after it is not sent.`
    );
  }

  if (get && transmits) {
    add(
      get[0], get[1], 'warning', 'W012',
      `<GET> makes fldigi discard the whole expanded macro, including its <RX>, after ` +
        `filling Name, QTH and Loc. No text is sent, but <TX> can still key the ` +
        `transmitter. Use <GET> only in macros that fill fields.`
    );
  }

  for (const [from, to] of unprintable) {
    let hell = startsInHell;
    for (const m of modeChanges) if (m.at < from) hell = m.hell;
    if (!hell) continue;
    add(
      from, to, 'info', 'W014',
      `Hell modes only have glyphs for printable ASCII. Each byte of this text is sent ` +
        `as a blank gap.`
    );
  }
}

/**
 * fldigi: crlf = mLine.rfind("\\n") -- note rfind, the LAST occurrence.
 * Everything from there is erased and replaced with a real newline, so any
 * text after the last marker is silently dropped, and any EARLIER marker on
 * the same line survives as literal backslash-n in the transmitted text.
 *
 * @param {string} line
 * @param {number} lineNo
 * @param {Finding[]} out
 */
function checkEscapes(line, lineNo, out) {
  const last = line.lastIndexOf('\\n');
  if (last === -1) return;

  const trailing = line.slice(last + 2);
  if (trailing.length > 0) {
    out.push({
      line: lineNo,
      startCol: last + 2,
      endCol: line.length,
      severity: 'warning',
      code: 'W002',
      message:
        `Text after the last '\\n' on a line is silently discarded by fldigi ` +
        `(it truncates the line at that point).`,
    });
  }

  let count = 0;
  for (let i = line.indexOf('\\n'); i !== -1 && i < last; i = line.indexOf('\\n', i + 2)) count++;
  if (count > 0) {
    out.push({
      line: lineNo,
      startCol: line.indexOf('\\n'),
      endCol: last,
      severity: 'warning',
      code: 'W003',
      message:
        `Only the LAST '\\n' on a line becomes a newline. The ${count} earlier ` +
        `marker(s) are transmitted literally as backslash-n. Split across lines instead.`,
    });
  }
}

/**
 * Scan a body line for tags and validate them.
 *
 * @param {string} line
 * @param {number} lineNo
 * @param {{immediate:Set<string>, inline:Set<string>, delayed:Set<string>}} tagSets
 * @param {Finding[]} out
 * @param {(open:string, col:number)=>void} onExecOpen
 */
function checkTags(line, lineNo, tagSets, out, onExecOpen) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '<') continue;
    const close = line.indexOf('>', i);
    if (close === -1) break;

    const inner = line.slice(i + 1, close);
    const whole = line.slice(i, close + 1);

    if (inner.startsWith('#')) { i = close; continue; }      // <#comment>
    if (/^COMMENT:/i.test(inner)) { i = close; continue; }   // <COMMENT:...>

    if (/^EXEC$/i.test(inner)) {
      // The block may close later on this same line, which is how fldigi's
      // own default macros are written. Only enter multi-line EXEC state if
      // no uppercase terminator follows on this line.
      const sameLineClose = line.indexOf('</EXEC>', close + 1);
      if (sameLineClose !== -1) {
        i = sameLineClose + '</EXEC>'.length - 1;
        continue;
      }
      const wrongCase = /<\/exec>/i.exec(line.slice(close + 1));
      if (wrongCase) {
        const at = close + 1 + wrongCase.index;
        out.push({
          line: lineNo,
          startCol: at,
          endCol: at + wrongCase[0].length,
          severity: 'error',
          code: 'E008',
          message:
            `'</EXEC>' must be uppercase. fldigi locates the closing tag with a ` +
            `case-sensitive search, so '${wrongCase[0]}' will not close the block.`,
        });
        i = at + wrongCase[0].length - 1;
        continue;
      }
      onExecOpen(whole, i);
      return; // rest of the line is shell text
    }
    if (/^\/EXEC$/i.test(inner)) { i = close; continue; }

    // <MACROS:path> gets extra scrutiny: a path fldigi cannot open makes it
    // call create_new_macros(), which REPLACES your macros with defaults and
    // writes them to macros.mdf.
    const macrosMatch = /^MACROS:(.*)$/i.exec(inner);
    if (macrosMatch) {
      checkMacrosPath(macrosMatch[1], lineNo, i + 1 + 'MACROS:'.length, out);
      i = close;
      continue;
    }

    let name = inner;
    let sets = tagSets.immediate;
    if (name.startsWith('!')) { name = name.slice(1); sets = tagSets.inline; }
    else if (name.startsWith('@')) { name = name.slice(1); sets = tagSets.delayed; }

    const colon = name.indexOf(':');
    if (colon !== -1) name = name.slice(0, colon);
    if (!name) { i = close; continue; }

    // Only flag things that actually look like a tag; macro bodies are free
    // text and legitimately contain '<' and '>'.
    if (!/^[A-Za-z][A-Za-z0-9_/+]*$/.test(name)) { i = close; continue; }

    if (!sets.has(name.toUpperCase()) && !STRUCTURAL_TAGS.has(name.toUpperCase())) {
      const prefix = inner.startsWith('!') ? 'inline ' : inner.startsWith('@') ? 'delayed ' : '';
      out.push({
        line: lineNo,
        startCol: i,
        endCol: close + 1,
        severity: 'error',
        code: 'E009',
        message: `Unknown ${prefix}macro tag '<${inner}>'. fldigi transmits unrecognized tags as literal text.`,
      });
    }
    i = close;
  }
}

/**
 * @param {string} path
 * @param {number} lineNo
 * @param {number} startCol
 * @param {Finding[]} out
 */
function checkMacrosPath(path, lineNo, startCol, out) {
  const end = startCol + path.length;
  /** @type {(sev:Severity, code:string, msg:string)=>void} */
  const add = (sev, code, msg) => {
    out.push({ line: lineNo, startCol, endCol: end, severity: sev, code, message: msg });
  };

  if (!path) {
    add('warning', 'W008', `<MACROS:> has an empty path; fldigi ignores it.`);
    return;
  }
  if (path.startsWith('~')) {
    add(
      'error',
      'E005',
      `fldigi does not expand '~'. The path is passed straight to ifstream, the open ` +
        `fails, and fldigi then REPLACES your macros with defaults and overwrites ` +
        `macros.mdf. Use a full absolute path.`
    );
    return;
  }
  if (path.includes('$')) {
    add(
      'error',
      'E005',
      `fldigi does not expand environment variables here. The open fails, and fldigi ` +
        `then REPLACES your macros with defaults and overwrites macros.mdf. ` +
        `Use a full absolute path.`
    );
    return;
  }
  const absolute = path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);
  if (!absolute) {
    add(
      'error',
      'E006',
      `Relative path resolves against fldigi's working directory, which is ` +
        `unpredictable for a GUI app. If the open fails, fldigi replaces your macros ` +
        `with defaults. Use a full absolute path.`
    );
  }
}

module.exports = { analyze, atoi, checkEscapes, checkTags, checkMacrosPath };