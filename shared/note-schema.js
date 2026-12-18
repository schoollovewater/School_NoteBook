/**
 * NOTE SCHEMA — dùng chung cho Sổ tay chính (index.html), Mini Note (mini.html) và CLI (mininote.js).
 * Mọi nguồn ghi chú đều phải tạo ra "page" theo đúng định dạng này để app chính hiển thị được.
 *
 * Page = { id, title, icon, blocks: [{id, type, content, indent}], tags: [], source, inbox, createdAt, updatedAt }
 */
(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.NoteSchema = api;
})(typeof self !== 'undefined' ? self : this, function () {

    const SOURCE_ICONS = { mini: '⚡', cli: '⌨️', share: '🔗', app: '📄' };

    function generateId() {
        return Math.random().toString(36).slice(2, 11);
    }

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function block(type, content, indent) {
        const safeContent = (type === 'image' || type === 'math' || type === 'table' || type === 'embed') ? String(content || '') : escapeHtml(content);
        return { id: generateId(), type: type, content: safeContent, indent: indent || 0 };
    }

    /**
     * Chuyển văn bản thô thành block của editor.
     *   "# x" → h1, "## x" → h2, "### x" → h3, "- x"/"* x" → bullet, "1. x" → number,
     *   "[] x"/"[ ] x" → todo, "[x] x" → todo đã xong, "> x" → quote, "---" → divider,
     *   khối ``` ... ``` → code. Dòng trống bị bỏ qua. Thụt 2 dấu cách = 1 cấp indent.
     * @param {string} text
     * @param {{forceType?: string}} [opts] forceType='todo' biến mọi dòng thành todo.
     */
    function textToBlocks(text, opts) {
        opts = opts || {};
        const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
        const blocks = [];
        let codeBuf = null;
        let codeLang = 'auto';

        lines.forEach(function (raw) {
            if (codeBuf !== null) {
                if (/^\s*```/.test(raw)) {
                    const b = block('code', codeBuf.join('\n'));
                    if (codeLang && codeLang !== 'auto') b.codeLang = codeLang;
                    blocks.push(b);
                    codeBuf = null;
                    codeLang = 'auto';
                } else {
                    codeBuf.push(raw);
                }
                return;
            }
            const fenceMatch = raw.match(/^\s*```([a-zA-Z0-9_+#-]*)\s*$/);
            if (fenceMatch) {
                codeBuf = [];
                codeLang = (fenceMatch[1] || '').toLowerCase() || 'auto';
                return;
            }
            if (!raw.trim()) return;

            const indent = Math.min(Math.floor((raw.match(/^ */)[0].length) / 2), 6);
            const line = raw.trim();
            let m;

            if (opts.forceType === 'todo') {
                m = line.match(/^(?:[-*]\s+)?\[( |x|X)?\]\s*(.*)$/);
                if (m) blocks.push(block('todo', (m[1] && m[1].toLowerCase() === 'x' ? '[x] ' : '') + m[2], indent));
                else blocks.push(block('todo', line.replace(/^[-*]\s+/, ''), indent));
                return;
            }

            if (line === '---') blocks.push({ id: generateId(), type: 'divider', content: '', indent: 0 });
            else if ((m = line.match(/^###\s+(.*)$/))) blocks.push(block('h3', m[1], indent));
            else if ((m = line.match(/^##\s+(.*)$/))) blocks.push(block('h2', m[1], indent));
            else if ((m = line.match(/^#\s+(.*)$/))) blocks.push(block('h1', m[1], indent));
            else if ((m = line.match(/^(?:[-*]\s+)?\[( |x|X)?\]\s*(.*)$/))) {
                blocks.push(block('todo', (m[1] && m[1].toLowerCase() === 'x' ? '[x] ' : '') + m[2], indent));
            }
            else if ((m = line.match(/^[-*•]\s+(.*)$/))) blocks.push(block('bullet', m[1], indent));
            else if ((m = line.match(/^\d+[.)]\s+(.*)$/))) blocks.push(block('number', m[1], indent));
            else if ((m = line.match(/^>\s?(.*)$/))) blocks.push(block('quote', m[1], indent));
            else if ((m = line.match(/^!\[(.*?)\]\((.+?)\)$/))) {
                blocks.push(block('image', JSON.stringify({ src: m[2], caption: m[1], width: '100%', align: 'center' }), indent));
            }
            else blocks.push(block('text', line, indent));
        });

        if (codeBuf !== null && codeBuf.length) {
            const b = block('code', codeBuf.join('\n'));
            if (codeLang && codeLang !== 'auto') b.codeLang = codeLang;
            blocks.push(b);
        }
        if (!blocks.length) blocks.push({ id: generateId(), type: 'text', content: '', indent: 0 });
        return blocks;
    }

    /** Chuẩn hoá tags: "a, b #c" | ["a"] → ["a","b","c"] */
    function normalizeTags(tags) {
        if (Array.isArray(tags)) return tags.map(function (t) { return String(t).trim(); }).filter(Boolean);
        return String(tags || '')
            .split(/[,#\n]/)
            .map(function (t) { return t.trim(); })
            .filter(Boolean);
    }

    /** Tạo page mới chuẩn schema từ dữ liệu ghi nhanh. */
    function makePage(data) {
        data = data || {};
        const now = new Date().toISOString();
        const source = data.source || 'app';
        return {
            id: data.id || generateId(),
            title: (data.title || '').trim(),
            icon: data.icon || SOURCE_ICONS[source] || '📄',
            blocks: data.blocks || textToBlocks(data.content || '', { forceType: data.forceType }),
            tags: normalizeTags(data.tags),
            source: source,
            user: (data.user && USERS.indexOf(data.user) >= 0) ? data.user : DEFAULT_USER,
            inbox: data.inbox !== undefined ? !!data.inbox : source !== 'app',
            createdAt: data.createdAt || now,
            updatedAt: now
        };
    }

    /**
     * Nhận doc từ Firestore (kể cả định dạng cũ {title, content, tldr, date} do Mini/CLI cũ gửi)
     * và trả về page hợp lệ. Trả về null nếu không phải ghi chú.
     * @returns {{page: object, migrated: boolean} | null}
     */
    function normalizeRemoteNote(docId, data) {
        if (!data) return null;
        const user = (data.user && USERS.indexOf(data.user) >= 0) ? data.user : DEFAULT_USER;
        if (Array.isArray(data.blocks)) {
            const page = Object.assign({}, data, { id: data.id || docId, user: user });
            if (page.updatedAt && typeof page.updatedAt.toDate === 'function') {
                page.updatedAt = page.updatedAt.toDate().toISOString();
            }
            return { page: page, migrated: !data.id };
        }
        if (typeof data.content === 'string') {
            const page = makePage({
                id: docId,
                title: data.title || 'Ghi chú nhanh',
                content: data.content,
                tags: data.tags,
                source: data.source || 'mini',
                user: user,
                inbox: true,
                createdAt: data.date || data.createdAt
            });
            return { page: page, migrated: true };
        }
        return null;
    }

    /** Tạo item từ vựng chuẩn của Kho từ vựng. */
    function makeVocabItem(data) {
        data = data || {};
        const allowed = ['TechAdvanced', 'TechCommon', 'TOEIC', 'Other'];
        return {
            id: 'v_' + generateId(),
            word: String(data.word || '').trim(),
            phonetic: String(data.phonetic || '').trim(),
            meaning: String(data.meaning || '').trim(),
            example: String(data.example || '').trim(),
            tag: allowed.indexOf(data.tag) >= 0 ? data.tag : 'Other',
            status: 'learning',
            user: (data.user && USERS.indexOf(data.user) >= 0) ? data.user : DEFAULT_USER,
            createdAt: Date.now()
        };
    }

    const LETTER_IPA_MAP = {
        'A': 'eɪ', 'B': 'biː', 'C': 'siː', 'D': 'diː', 'E': 'iː', 'F': 'ef', 'G': 'dʒiː',
        'H': 'eɪtʃ', 'I': 'aɪ', 'J': 'dʒeɪ', 'K': 'keɪ', 'L': 'el', 'M': 'em', 'N': 'en',
        'O': 'oʊ', 'P': 'piː', 'Q': 'kjuː', 'R': 'ɑːr', 'S': 'es', 'T': 'tiː', 'U': 'juː',
        'V': 'viː', 'W': 'ˈdʌb.əl.juː', 'X': 'eks', 'Y': 'waɪ', 'Z': 'ziː'
    };

    function getAcronymLetterIPA(word) {
        if (!word) return '';
        const clean = String(word).replace(/[^A-Za-z]/g, '').toUpperCase();
        if (!clean || clean.length < 2 || clean.length > 7) return '';
        const parts = clean.split('').map(function (ch) { return LETTER_IPA_MAP[ch] || ch; });
        if (parts.length === 1) return '/' + parts[0] + '/';
        const last = parts.pop();
        return '/ˌ' + parts.join('.') + 'ˈ' + last + '/';
    }

    function escapeRegExp(str) {
        return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    const VN_DIACRITICS_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

    function formatPhoneticOutput(raw) {
        const t = String(raw || '').trim();
        if (!t) return '';
        if ((t.startsWith('/') && t.endsWith('/')) || (t.startsWith('[') && t.endsWith(']'))) return t;
        return '/' + t.replace(/^\/+|\/+$/g, '').trim() + '/';
    }

    function normalizeSpacedDashes(line) {
        // Chỉ chuẩn hóa gạch nối sát dấu ngoặc hoặc gạch chéo như "(n)- Nghĩa" hoặc "/ipa/- Nghĩa",
        // TUYỆT ĐỐI KHÔNG cắt các từ ghép có gạch nối như "face-to-face", "hands-on", "Over-The-Air"
        return String(line)
            .replace(/([)\/\]])[-–—](\s+)/g, '$1 - ')
            .replace(/(\s+)[-–—]([(\/\[\w\u00C0-\u1EF9])/g, ' - $2')
            .replace(/([)\/\]])[-–—]([^\s\-–—])/g, '$1 - $2');
    }

    function splitByTermSep(line, termSep, customTermSep, rowSep) {
        if (termSep === 'custom' && customTermSep) {
            if (/^\s+$/.test(customTermSep)) {
                return line.split(customTermSep);
            }
            const re = new RegExp('\\s*' + escapeRegExp(customTermSep) + '\\s*');
            return line.split(re);
        }
        if (termSep === 'tab') return line.split('\t');
        if (termSep === 'pipe') return line.split(/\s*\|\s*/);
        if (termSep === 'colon') return line.split(/\s*:\s*/);
        if (termSep === 'semicolon') return line.split(/\s*;\s*/);
        if (termSep === 'comma') return line.split(/\s*,\s*/);
        if (termSep === 'dot') return line.split(/\s*\.\s*/);
        if (termSep === 'slash') return line.split(/\s*\/\s*/);
        if (termSep === 'dash') {
            const norm = normalizeSpacedDashes(line);
            if (/\s+[-–—]\s+/.test(norm)) return norm.split(/\s+[-–—]\s+/);
            return line.split(/\s*[-–—]\s*/);
        }

        // Chế độ auto: Ưu tiên Tab -> Pipe -> Spaced Dash -> Arrow -> Colon -> Semicolon -> Comma -> Single Dash
        if (line.includes('\t')) return line.split('\t');
        if (line.includes('|')) return line.split(/\s*\|\s*/);
        const norm = normalizeSpacedDashes(line);
        if (/\s+[-–—]\s+/.test(norm)) return norm.split(/\s+[-–—]\s+/);
        if (/\s*(?:=>|->|→)\s*/.test(line)) return line.split(/\s*(?:=>|->|→)\s*/);
        if (line.includes(':')) return line.split(/\s*:\s*/);
        if (rowSep !== 'semicolon' && line.includes(';')) return line.split(/\s*;\s*/);
        if (line.includes(',')) return line.split(/\s*,\s*/);
        const dashSplit = line.split(/\s*[-–—]\s*/);
        if (dashSplit.length === 2 && dashSplit[0].trim() && dashSplit[1].trim()) return dashSplit;
        return [line];
    }

    /**
     * Bộ phân tích văn bản danh sách từ vựng Quizlet / Excel / Text.
     * Hỗ trợ truyền object options hoặc 5 tham số kiểu cũ (tương thích ngược 100%).
     */
    function parseQuizletVocabText(rawText, termSepOrOpts, rowSepArg, defaultTagArg, isAcronymModeArg) {
        if (!rawText || !String(rawText).trim()) return [];

        let opts = {};
        if (termSepOrOpts && typeof termSepOrOpts === 'object') {
            opts = termSepOrOpts;
        } else {
            opts = {
                termSep: termSepOrOpts || 'auto',
                rowSep: rowSepArg || 'newline',
                defaultTag: defaultTagArg || 'auto',
                isAcronymMode: !!isAcronymModeArg
            };
        }

        const termSep = opts.termSep || 'auto';
        const customTermSep = opts.customTermSep || '';
        const phoneticMode = opts.phoneticMode || 'auto';
        const customPhoneticSep = opts.customPhoneticSep || '';
        const rowSep = opts.rowSep || 'newline';
        const customRowSep = opts.customRowSep || '';
        const defaultTag = opts.defaultTag || 'auto';
        const isAcronymMode = !!opts.isAcronymMode;

        let rows = [];
        if (rowSep === 'semicolon') {
            rows = String(rawText).split(';');
        } else if (rowSep === 'blankline') {
            rows = String(rawText).split(/\r?\n\s*\r?\n/);
        } else if (rowSep === 'custom' && customRowSep) {
            rows = String(rawText).split(customRowSep);
        } else {
            rows = String(rawText).split(/\r?\n/);
        }

        const results = [];
        const slashUsedAsTermSep = (termSep === 'slash') || (termSep === 'custom' && customTermSep.trim() === '/');

        rows.forEach(function (row) {
            let line = String(row || '').trim();
            if (!line) return;
            if (line.startsWith('//') || line.startsWith('#')) return;

            // Bỏ số thứ tự đầu dòng dạng "1. " hoặc "1) " trừ khi người dùng đang tách bằng dấu chấm
            if (termSep !== 'dot') {
                line = line.replace(/^\d+[.)]\s+/, '');
            }

            let phonetic = '';

            // 1. Tách phiên âm dạng cặp ngoặc trước khi chia cột (nếu chế độ auto hoặc custom_sep dùng cặp bọc)
            if (phoneticMode === 'auto' || phoneticMode === 'brackets') {
                // Khớp cặp chuẩn /.../ hoặc [...] (không ăn nhầm tiếng Việt có dấu hoặc URL)
                const bracketRe = slashUsedAsTermSep
                    ? /\[([^\]\n]{1,60})\]/
                    : /\/([^\/\n]{1,60})\/|\[([^\]\n]{1,60})\]/;
                const m = line.match(bracketRe);
                if (m) {
                    const inner = (m[1] !== undefined ? m[1] : m[2] || '').trim();
                    if (inner && !VN_DIACRITICS_RE.test(inner) && !inner.includes('://')) {
                        phonetic = formatPhoneticOutput(inner);
                        line = line.replace(m[0], ' ');
                    }
                }
            } else if (phoneticMode === 'custom_sep' && customPhoneticSep) {
                const cp = customPhoneticSep.trim();
                const pairMap = {
                    '()': ['(', ')'], '(': ['(', ')'],
                    '[]': ['[', ']'], '[': ['[', ']'],
                    '{}': ['{', '}'], '{': ['{', '}'],
                    '<>': ['<', '>'], '<': ['<', '>'],
                    '/': ['/', '/']
                };
                if (pairMap[cp] && !(cp === '/' && slashUsedAsTermSep)) {
                    const o = escapeRegExp(pairMap[cp][0]);
                    const c = escapeRegExp(pairMap[cp][1]);
                    const re = new RegExp(o + '([^' + c + '\\n]{1,60})' + c);
                    const m = line.match(re);
                    if (m && m[1] && m[1].trim()) {
                        phonetic = formatPhoneticOutput(m[1]);
                        line = line.replace(m[0], ' ');
                    }
                }
            }

            // 2. Chia các phần theo dấu phân tách nghĩa (termSep)
            let rawParts = splitByTermSep(line, termSep, customTermSep, rowSep)
                .map(function (p) { return p.trim(); })
                .filter(Boolean);
            if (rawParts.length === 0) return;

            let word = rawParts[0];
            let fullform = '';
            let meaning = '';

            // 3. Ánh xạ cột theo chế độ (col2 / col3 / Acronym / Thường)
            const isUpperAcronym = /^[A-Z0-9]{2,7}$/.test(word) && word === word.toUpperCase();
            const shouldBeAcronym = isAcronymMode || (isUpperAcronym && rawParts.length >= 3 && phoneticMode !== 'col2' && phoneticMode !== 'col3');

            if (phoneticMode === 'col2') {
                if (shouldBeAcronym) {
                    if (rawParts.length >= 4) {
                        word = rawParts[0];
                        fullform = rawParts[1];
                        phonetic = formatPhoneticOutput(rawParts[2]);
                        meaning = rawParts.slice(3).join(' - ');
                    } else if (rawParts.length === 3) {
                        word = rawParts[0];
                        fullform = rawParts[1];
                        meaning = rawParts[2];
                    } else if (rawParts.length === 2) {
                        word = rawParts[0];
                        fullform = rawParts[1];
                    }
                } else {
                    if (rawParts.length >= 3) {
                        word = rawParts[0];
                        phonetic = formatPhoneticOutput(rawParts[1]);
                        meaning = rawParts.slice(2).join(' - ');
                    } else if (rawParts.length === 2) {
                        word = rawParts[0];
                        meaning = rawParts[1];
                    }
                }
            } else if (phoneticMode === 'col3') {
                if (shouldBeAcronym) {
                    if (rawParts.length >= 4) {
                        word = rawParts[0];
                        fullform = rawParts[1];
                        meaning = rawParts[2];
                        phonetic = formatPhoneticOutput(rawParts[3]);
                    } else if (rawParts.length === 3) {
                        word = rawParts[0];
                        fullform = rawParts[1];
                        meaning = rawParts[2];
                    } else if (rawParts.length === 2) {
                        word = rawParts[0];
                        fullform = rawParts[1];
                    }
                } else {
                    if (rawParts.length >= 3) {
                        word = rawParts[0];
                        meaning = rawParts[1];
                        phonetic = formatPhoneticOutput(rawParts.slice(2).join(' '));
                    } else if (rawParts.length === 2) {
                        word = rawParts[0];
                        meaning = rawParts[1];
                    }
                }
            } else {
                if (shouldBeAcronym) {
                    if (rawParts.length >= 3) {
                        word = rawParts[0];
                        fullform = rawParts[1];
                        meaning = rawParts.slice(2).join(' - ');
                    } else if (rawParts.length === 2) {
                        word = rawParts[0];
                        fullform = rawParts[1];
                    }
                } else {
                    if (rawParts.length >= 2) {
                        word = rawParts[0];
                        meaning = rawParts.slice(1).join(' - ');
                    }
                }
            }

            // 4. Nếu phoneticMode === 'custom_sep' với dấu ngăn cách (như |, ., :, -, ;, ~, //...)
            if (phoneticMode === 'custom_sep' && !phonetic && customPhoneticSep) {
                const cp = customPhoneticSep.trim();
                const isPair = ['()', '(', '[]', '[', '{}', '{', '<>', '<'].indexOf(cp) >= 0;
                if (!isPair && cp) {
                    const sepRe = new RegExp('\\s*' + escapeRegExp(cp) + '\\s*');
                    if (word && sepRe.test(word)) {
                        const wParts = word.split(sepRe).map(function (s) { return s.trim(); }).filter(Boolean);
                        if (wParts.length >= 2) {
                            word = wParts[0];
                            phonetic = formatPhoneticOutput(wParts.slice(1).join(' '));
                        }
                    } else if (meaning && sepRe.test(meaning)) {
                        const mParts = meaning.split(sepRe).map(function (s) { return s.trim(); }).filter(Boolean);
                        if (mParts.length >= 2) {
                            // Nếu phần đầu không có dấu tiếng Việt thì coi là phiên âm, ngược lại phần cuối là phiên âm
                            if (!VN_DIACRITICS_RE.test(mParts[0])) {
                                phonetic = formatPhoneticOutput(mParts[0]);
                                meaning = mParts.slice(1).join(' - ');
                            } else {
                                phonetic = formatPhoneticOutput(mParts[mParts.length - 1]);
                                meaning = mParts.slice(0, -1).join(' - ');
                            }
                        }
                    }
                }
            }

            // Dọn dấu thừa ở đầu nghĩa
            meaning = meaning.replace(/^[\s\-–—:|.]+/, '').trim();

            let tag = defaultTag;
            if (tag === 'auto') {
                tag = (shouldBeAcronym || fullform || isUpperAcronym) ? 'Acronym' : 'TechCommon';
            }

            if (!phonetic && phoneticMode !== 'none' && (tag === 'Acronym' || isUpperAcronym)) {
                phonetic = getAcronymLetterIPA(word);
            }

            if (word) {
                results.push({
                    word: word,
                    fullform: fullform,
                    phonetic: phonetic,
                    meaning: meaning || 'Chưa có nghĩa',
                    example: '',
                    tag: tag,
                    status: 'learning'
                });
            }
        });

        return results;
    }

    const DEFAULT_USER = 'school';
    const USERS = ['school', 'water'];

    function getUserStorageKeys(user) {
        const u = (user && USERS.indexOf(user) >= 0) ? user : DEFAULT_USER;
        return {
            pages: `schooldb_${u}_pages`,
            vocab: `schooldb_${u}_vocab_items`,
            deleted: `schooldb_${u}_deleted_pages`,
            activePage: `schooldb_${u}_active_page`,
            workspace: `schooldb_${u}_workspace`,
            miniDrafts: `mini_drafts_${u}`,
            miniOutbox: `mini_outbox_${u}`
        };
    }

    return {
        VERSION: '4.11.4',
        DEFAULT_USER: DEFAULT_USER,
        USERS: USERS,
        getUserStorageKeys: getUserStorageKeys,
        STORAGE_KEYS: {
            pages: 'schooldb_pages',
            vocab: 'schooldb_vocab_items',
            theme: 'theme',
            miniDrafts: 'mini_drafts',
            miniOutbox: 'mini_outbox'
        },
        CHANNEL: 'schooldb',
        generateId: generateId,
        escapeHtml: escapeHtml,
        block: block,
        textToBlocks: textToBlocks,
        normalizeTags: normalizeTags,
        makePage: makePage,
        normalizeRemoteNote: normalizeRemoteNote,
        makeVocabItem: makeVocabItem,
        getAcronymLetterIPA: getAcronymLetterIPA,
        parseQuizletVocabText: parseQuizletVocabText
    };
});
