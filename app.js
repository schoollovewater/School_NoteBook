// --- CONFIG & STATE ---
const APP_VERSION = 'v4.3.2';
const CURRENT_USER_KEY = 'schooldb_current_user';
const DELETED_PAGES_KEY = 'schooldb_deleted_pages';

function getCurrentUser() {
    try {
        const path = (typeof window !== 'undefined' && window.location) ? window.location.pathname.toLowerCase() : '';
        if (path.includes('/water')) return 'water';
        if (path.includes('/school')) return 'school';
        if (typeof window !== 'undefined' && window.location && window.location.search) {
            const urlParams = new URLSearchParams(window.location.search);
            const branchParam = urlParams.get('user') || urlParams.get('branch');
            if (branchParam === 'water') return 'water';
            if (branchParam === 'school') return 'school';
        }
        const val = localStorage.getItem(CURRENT_USER_KEY);
        return (val === 'water') ? 'water' : 'school';
    } catch (e) { return 'school'; }
}

function getUserStorageKeys(user) {
    const u = (user === 'water') ? 'water' : 'school';
    return {
        pages: `schooldb_${u}_pages`,
        vocab: `schooldb_${u}_vocab_items`,
        deleted: `schooldb_${u}_deleted_pages`,
        activePage: `schooldb_${u}_active_page`,
        workspace: `schooldb_${u}_workspace`
    };
}

function getPagesStorageKey(user = (appState ? appState.currentUser : getCurrentUser())) {
    return getUserStorageKeys(user).pages;
}
function getVocabStorageKey(user = (appState ? appState.currentUser : getCurrentUser())) {
    return getUserStorageKeys(user).vocab;
}
function getDeletedPagesStorageKey(user = (appState ? appState.currentUser : getCurrentUser())) {
    return getUserStorageKeys(user).deleted;
}
function getWorkspaceStorageKey(user = (appState ? appState.currentUser : getCurrentUser())) {
    return getUserStorageKeys(user).workspace;
}

function initUserBranchMigration() {
    try {
        const legacyPagesRaw = localStorage.getItem('schooldb_pages');
        let schoolPagesRaw = localStorage.getItem('schooldb_school_pages');
        
        let hasSchoolPages = false;
        if (schoolPagesRaw) {
            try {
                const p = JSON.parse(schoolPagesRaw);
                if (p && typeof p === 'object' && Object.keys(p).length > 0) hasSchoolPages = true;
            } catch (e) {}
        }
        
        // Nếu school_pages chưa có hoặc rỗng ({}) mà legacyPages có dữ liệu -> khôi phục ngay!
        if (!hasSchoolPages && legacyPagesRaw) {
            try {
                const legacy = JSON.parse(legacyPagesRaw);
                if (legacy && typeof legacy === 'object' && Object.keys(legacy).length > 0) {
                    localStorage.setItem('schooldb_school_pages', legacyPagesRaw);
                }
            } catch (e) {}
        }

        const legacyVocab = localStorage.getItem('schooldb_vocab_items');
        let schoolVocab = localStorage.getItem('schooldb_school_vocab_items');
        let hasSchoolVocab = false;
        if (schoolVocab) {
            try {
                const v = JSON.parse(schoolVocab);
                if (Array.isArray(v) && v.length > 0) hasSchoolVocab = true;
            } catch (e) {}
        }
        if (!hasSchoolVocab && legacyVocab) {
            localStorage.setItem('schooldb_school_vocab_items', legacyVocab);
        }

        const legacyDel = localStorage.getItem('schooldb_deleted_pages');
        if (legacyDel && !localStorage.getItem('schooldb_school_deleted_pages')) {
            localStorage.setItem('schooldb_school_deleted_pages', legacyDel);
        }
        const legacyWs = localStorage.getItem('schooldb_workspace');
        if (legacyWs && !localStorage.getItem('schooldb_school_workspace')) {
            localStorage.setItem('schooldb_school_workspace', legacyWs);
        }
        if (!localStorage.getItem(CURRENT_USER_KEY)) {
            localStorage.setItem(CURRENT_USER_KEY, getCurrentUser());
        }
    } catch (e) {
        console.warn('Branch migration warning:', e);
    }
}
initUserBranchMigration();

const appState = {
    currentUser: getCurrentUser(),
    theme: localStorage.getItem('theme') || 'dark',
    activePageId: null,
    pages: {} // In-memory cache
};

// --- DOM ELEMENTS ---
const elements = {
    themeToggle: document.getElementById('theme-toggle'),
    pageTitleInput: document.getElementById('page-title'),
    blockEditor: document.getElementById('block-editor'),
    slashMenu: document.getElementById('slash-menu'),
    pageList: document.getElementById('page-list'),
    breadcrumb: document.getElementById('breadcrumb'),
    saveStatus: document.getElementById('save-status'),
    vocabContainer: document.getElementById('vocab-container'),
    editorContainer: document.getElementById('editor-container')
};

// --- FIREBASE SYNC & DELETION TRACKING ---
let db;
let firebaseSyncTimeout;
let vocabSyncTimeout;
let localViewStateTimeout;
let hasPendingLocalSave = false;
let cloudSyncReady = false;
let cloudInitialServerSyncDone = false;
let isCloudWriteInFlight = false;
let cloudWriteReschedule = false;
const pendingCloudPageIds = new Set();
const lastCloudSyncedSignature = {};

function getDeletedPagesMap() {
    try {
        const key = getDeletedPagesStorageKey();
        let raw = localStorage.getItem(key);
        if (!raw && appState.currentUser === 'school') {
            raw = localStorage.getItem(DELETED_PAGES_KEY);
        }
        const parsed = JSON.parse(raw || '{}');
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) {
        return {};
    }
}

function saveDeletedPagesMap(map) {
    try {
        const entries = Object.entries(map || {})
            .sort((a, b) => (Number(b[1]) || 0) - (Number(a[1]) || 0))
            .slice(0, 500);
        const trimmed = Object.fromEntries(entries);
        const key = getDeletedPagesStorageKey();
        localStorage.setItem(key, JSON.stringify(trimmed));
        if (appState.currentUser === 'school') {
            localStorage.setItem(DELETED_PAGES_KEY, JSON.stringify(trimmed));
        }
        return trimmed;
    } catch (e) {
        return map || {};
    }
}

function markPageDeleted(pageIds) {
    const ids = (Array.isArray(pageIds) ? pageIds : [pageIds]).filter(Boolean);
    if (!ids.length) return;
    const map = getDeletedPagesMap();
    const now = Date.now();
    const cloudPatch = {};
    ids.forEach(id => {
        map[id] = now;
        cloudPatch[id] = now;
    });
    saveDeletedPagesMap(map);
    if (db && Object.keys(cloudPatch).length > 0) {
        const metaDoc = appState.currentUser === 'water' ? 'deleted_pages_water' : 'deleted_pages';
        db.collection('meta').doc(metaDoc).set(cloudPatch, { merge: true })
            .catch(err => console.warn('Deleted tombstone sync warning:', err));
    }
    broadcastLocalChange('pages-deleted', { ids, user: appState.currentUser });
}

function isBlankPage(page) {
    if (!page || typeof page !== 'object') return true;
    const title = (page.title || '').trim();
    if (title) return false;
    if (page.cover) return false;
    if (page.icon && page.icon !== '📄' && page.icon !== '⚡') return false;
    const blocks = Array.isArray(page.blocks) ? page.blocks : [];
    if (blocks.length === 0) return true;
    return blocks.every(b => {
        if (!b) return true;
        if (b.type && b.type !== 'text') return false;
        const plain = String(b.content || '')
            .replace(/<br\s*\/?>/gi, '')
            .replace(/<[^>]*>/g, '')
            .replace(/&nbsp;/gi, ' ')
            .trim();
        return plain === '';
    });
}

function getPageContentSignature(page) {
    if (!page) return '';
    const blocksSig = (Array.isArray(page.blocks) ? page.blocks : []).map(b => ({
        id: b.id || '',
        type: b.type || 'text',
        content: b.content || '',
        indent: b.indent || 0,
        color: b.color || '',
        bgColor: b.bgColor || '',
        codeLang: b.codeLang || '',
        lineNumbers: b.lineNumbers !== undefined ? !!b.lineNumbers : undefined,
        wordWrap: b.wordWrap !== undefined ? !!b.wordWrap : undefined
    }));
    return JSON.stringify({
        title: page.title || '',
        icon: page.icon || '📄',
        cover: page.cover || null,
        font: page.font || 'default',
        smallText: !!page.smallText,
        fullWidth: !!page.fullWidth,
        locked: !!page.locked,
        inbox: !!page.inbox,
        tags: page.tags || [],
        blocks: blocksSig
    });
}

if (typeof window.USE_FIREBASE !== 'undefined' && window.USE_FIREBASE) {
    if (!firebase.apps.length) {
        firebase.initializeApp(window.firebaseConfig);
    }
    db = firebase.firestore();
    try {
        db.enablePersistence({ synchronizeTabs: true }).catch(err => {
            if (err.code === 'failed-precondition') {
                console.warn('Firestore multi-tab persistence: active in another tab');
            } else if (err.code === 'unimplemented') {
                console.warn('Firestore persistence not supported in this browser');
            }
        });
    } catch (e) {
        console.warn('Firestore persistence init warning:', e);
    }
}

function broadcastLocalChange(type, payload) {
    if ('BroadcastChannel' in window) {
        try {
            const ch = new BroadcastChannel(NoteSchema.CHANNEL);
            ch.postMessage(Object.assign({ type: type }, payload || {}));
        } catch (e) {}
    }
}

function updateSyncStatusUI(status, customMsg) {
    const el = (typeof elements !== 'undefined' && elements.saveStatus) || document.getElementById('save-status');
    if (!el) return;
    
    el.className = 'save-status ' + (status || '');
    let icon = 'ri-cloud-line';
    let text = 'Đã lưu';

    switch (status) {
        case 'saving':
            icon = 'ri-loader-4-line ri-spin';
            text = customMsg || 'Đang lưu...';
            break;
        case 'syncing':
            icon = 'ri-refresh-line ri-spin';
            text = customMsg || 'Đang đồng bộ...';
            break;
        case 'synced':
            icon = 'ri-checkbox-circle-line';
            text = customMsg || 'Đã đồng bộ';
            break;
        case 'offline':
            icon = 'ri-wifi-off-line';
            text = customMsg || 'Offline (Lưu máy)';
            break;
        case 'error':
            icon = 'ri-error-warning-line';
            text = customMsg || 'Lỗi Cloud';
            break;
        case 'local-only':
            icon = 'ri-save-line';
            text = customMsg || 'Đã lưu máy';
            break;
        default:
            icon = 'ri-checkbox-circle-line';
            text = customMsg || 'Đã đồng bộ';
    }

    el.innerHTML = `<i class="${icon}"></i> <span class="save-status-text">${text}</span>`;
}

// --- WORKSPACE & USER SWITCHER (USER SCHOOL vs USER WATER) ---
function updateWorkspaceProfileUI() {
    const user = appState ? (appState.currentUser || 'school') : getCurrentUser();
    const isWater = user === 'water';

    const avatarEl = document.getElementById('current-workspace-avatar');
    const badgeEl = document.getElementById('current-workspace-badge');
    const nameEl = document.getElementById('current-workspace-name');
    const checkSchool = document.getElementById('ws-check-school');
    const checkWater = document.getElementById('ws-check-water');
    const itemSchool = document.getElementById('ws-item-school');
    const itemWater = document.getElementById('ws-item-water');

    if (badgeEl) {
        badgeEl.textContent = isWater ? '💧 WATER' : '🏫 SCHOOL';
        badgeEl.style.background = isWater ? 'rgba(14, 165, 233, 0.2)' : 'rgba(245, 158, 11, 0.2)';
        badgeEl.style.color = isWater ? '#38bdf8' : '#f59e0b';
        badgeEl.style.display = 'inline-flex';
        badgeEl.style.alignItems = 'center';
        badgeEl.style.whiteSpace = 'nowrap';
    }

    if (avatarEl) {
        if (isWater) {
            avatarEl.innerHTML = '<span style="font-size: 20px;">💧</span>';
            avatarEl.style.display = 'flex';
            avatarEl.style.alignItems = 'center';
            avatarEl.style.justifyContent = 'center';
            avatarEl.style.background = 'linear-gradient(135deg, #0ea5e9, #0284c7)';
            avatarEl.style.borderRadius = '8px';
        } else {
            avatarEl.innerHTML = '<img src="/s-labs/s-note/icon-192.png" alt="S-Note" id="current-workspace-avatar-img" style="border-radius:8px;">';
            avatarEl.style.background = 'none';
        }
    }

    if (nameEl) {
        const wsKey = getWorkspaceStorageKey(user);
        const savedName = localStorage.getItem(wsKey);
        const defaultName = isWater ? 'S-Note (Water)' : 'S-Note';
        nameEl.textContent = (!savedName || savedName === 'School NoteBook' || savedName === 'Water NoteBook') ? defaultName : savedName;
    }

    const vocabSideLabel = document.getElementById('open-vocab-eb-label');
    const vocabHeaderLabel = document.getElementById('vocab-mobile-header-label');
    const vocabHeaderLink = document.getElementById('vocab-mobile-header-link');
    if (vocabSideLabel) vocabSideLabel.textContent = isWater ? 'W-Vocab (IELTS 6.5) 🎧' : 'S-Vocab (Từ vựng) 🎧';
    if (vocabHeaderLabel) vocabHeaderLabel.textContent = isWater ? 'W-Vocab IELTS 6.5 🎧' : 'S-Vocab Mobile 🎧';
    if (vocabHeaderLink) vocabHeaderLink.href = isWater ? '/water/vocab' : '/school/vocab';

    if (typeof document !== 'undefined') {
        document.title = isWater ? 'S-Note (Water) 💧 — Sổ tay & Từ vựng' : 'S-Note — Sổ tay học tập & Flashcard';
    }

    if (checkSchool) checkSchool.style.display = isWater ? 'none' : 'inline-block';
    if (checkWater) checkWater.style.display = isWater ? 'inline-block' : 'none';

    if (itemSchool) itemSchool.classList.toggle('active', !isWater);
    if (itemWater) itemWater.classList.toggle('active', isWater);

    document.documentElement.setAttribute('data-workspace-user', user);
}

function initWorkspaceSwitcher() {
    const btn = document.getElementById('workspace-profile-btn');
    const popover = document.getElementById('workspace-switch-popover');
    if (btn && popover) {
        btn.onclick = (e) => {
            e.stopPropagation();
            const isShown = popover.style.display === 'block';
            popover.style.display = isShown ? 'none' : 'block';
        };
        document.addEventListener('click', (e) => {
            if (!btn.contains(e.target) && !popover.contains(e.target)) {
                popover.style.display = 'none';
            }
        });
    }
    updateWorkspaceProfileUI();
}

window.app = window.app || {};

window.app.switchUser = function(newUser) {
    if (newUser !== 'school' && newUser !== 'water') return;
    
    // 1. Lưu lại trang hiện tại nếu đang chỉnh sửa
    try {
        if (appState.activePageId && appState.pages[appState.activePageId]) {
            saveCurrentPageToState();
            savePagesToStorage();
        }
        localStorage.setItem(getUserStorageKeys(appState.currentUser).activePage, appState.activePageId || '');
        localStorage.setItem(CURRENT_USER_KEY, newUser);
    } catch (e) {}

    // 2. Chuyển thẳng trang sang URL của user đó (Sạch sẽ, đầy đủ tải mới)
    const isLocal = location.protocol === 'file:' || location.port !== '';
    const targetUrl = isLocal ? `app.html?user=${newUser}` : `/${newUser}`;
    window.location.href = targetUrl;
};

// --- INITIALIZATION ---
function initApp() {
    applyTheme(appState.theme);
    initSortable();
    initWorkspaceSwitcher();
    
    elements.themeToggle.addEventListener('click', () => {
        appState.theme = appState.theme === 'dark' ? 'light' : 'dark';
        localStorage.setItem('theme', appState.theme);
        applyTheme(appState.theme);
    });

    elements.pageTitleInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            focusFirstBlockOrCreate();
        }
    });
    
    elements.pageTitleInput.addEventListener('input', () => {
        updatePageTitle(elements.pageTitleInput.value);
        triggerSave();
    });

    elements.pageTitleInput.addEventListener('paste', (e) => {
        let text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        text = (text || '').replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ');
        if (text.includes('\n')) {
            e.preventDefault();
            const lines = text.split('\n');
            elements.pageTitleInput.value = lines[0].trim();
            updatePageTitle(elements.pageTitleInput.value);

            const remainingLines = lines.slice(1);
            let firstBlock = elements.blockEditor.querySelector('.block-wrapper');
            let insertAfter = null;

            remainingLines.forEach(line => {
                if (!line.trim() && !insertAfter) return;
                const newWrapper = createBlockElement('text', escapeHtml(line), generateId(), 0);
                if (!insertAfter) {
                    if (firstBlock) {
                        elements.blockEditor.insertBefore(newWrapper, firstBlock);
                    } else {
                        elements.blockEditor.appendChild(newWrapper);
                    }
                } else {
                    insertAfter.parentNode.insertBefore(newWrapper, insertAfter.nextSibling);
                }
                insertAfter = newWrapper;
            });
            updateNumberPrefixes();
            triggerSave();
        }
    });

    document.getElementById('new-page-btn').addEventListener('click', createNewPage);
    const sidebarNewBtn = document.getElementById('sidebar-new-page-btn');
    if (sidebarNewBtn) sidebarNewBtn.addEventListener('click', createNewPage);

    // Header Actions
    document.getElementById('add-cover-btn').addEventListener('click', addCover);
    document.getElementById('add-icon-btn').addEventListener('click', changeIcon);
    document.querySelector('.change-cover-btn').addEventListener('click', changeCover);
    document.getElementById('page-icon').addEventListener('click', changeIcon);
    
    document.getElementById('search-btn').addEventListener('click', openSearchModal);
    document.getElementById('settings-btn').addEventListener('click', () => {
        document.getElementById('settings-modal').style.display = 'flex';
        const wsKey = getWorkspaceStorageKey();
        const fallbackName = (appState.currentUser === 'water') ? 'S-Note (Water)' : 'S-Note';
        const storedWs = localStorage.getItem(wsKey);
        document.getElementById('setting-workspace-name').value = (!storedWs || storedWs === 'School NoteBook' || storedWs === 'Water NoteBook') ? fallbackName : storedWs;
        const settingVer = document.getElementById('setting-app-version');
        if (settingVer) settingVer.textContent = APP_VERSION;
        const keyInput = document.getElementById('setting-gemini-api-key');
        if (keyInput && typeof aiService !== 'undefined') keyInput.value = aiService.getApiKey();
        const modelSelect = document.getElementById('setting-gemini-model');
        if (modelSelect && typeof aiService !== 'undefined') {
            aiService.updateModelSelectUI();
        }
    });
    
    // Settings Save
    document.getElementById('setting-workspace-name').addEventListener('input', (e) => {
        const newName = e.target.value;
        const wsKey = getWorkspaceStorageKey();
        localStorage.setItem(wsKey, newName);
        if (appState.currentUser === 'school') {
            localStorage.setItem('schooldb_workspace', newName);
        }
        const wsNameEl = document.querySelector('.workspace-name');
        if (wsNameEl) wsNameEl.textContent = newName || (appState.currentUser === 'water' ? 'S-Note (Water)' : 'S-Note');
        updatePageTitle(elements.pageTitleInput.value);
    });

    // Force Update / Clear Cache & Reload
    const forceUpdateBtn = document.getElementById('btn-force-update');
    if (forceUpdateBtn) {
        forceUpdateBtn.addEventListener('click', async () => {
            forceUpdateBtn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Đang làm mới...';
            try {
                if ('serviceWorker' in navigator) {
                    const regs = await navigator.serviceWorker.getRegistrations();
                    for (let reg of regs) {
                        await reg.unregister();
                    }
                }
                if ('caches' in window) {
                    const keys = await caches.keys();
                    for (let key of keys) {
                        if (key !== 'school-tts-cache-v1') {
                            await caches.delete(key);
                        }
                    }
                }
                showToast('🔄 Đã dọn dẹp cache, đang nạp bản mới nhất...');
                setTimeout(() => {
                    window.location.reload(true);
                }, 500);
            } catch (err) {
                console.error('Lỗi khi làm mới cache:', err);
                window.location.reload(true);
            }
        });
    }
    
    // Topbar Actions (Share & More)
    const shareBtn = document.getElementById('topbar-share-btn');
    const moreBtn = document.getElementById('topbar-more-btn');
    const sharePopover = document.getElementById('share-popover');
    const morePopover = document.getElementById('more-popover');
    
    if (shareBtn && sharePopover) {
        shareBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (morePopover) morePopover.style.display = 'none';
            const isVisible = sharePopover.style.display === 'block';
            if (isVisible) {
                sharePopover.style.display = 'none';
                return;
            }
            const rect = shareBtn.getBoundingClientRect();
            sharePopover.style.display = 'block';
            sharePopover.style.top = `${rect.bottom + 8}px`;
            sharePopover.style.right = `${Math.max(16, window.innerWidth - rect.right)}px`;
        });
    }

    if (moreBtn && morePopover) {
        moreBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (sharePopover) sharePopover.style.display = 'none';
            const isVisible = morePopover.style.display === 'block';
            if (isVisible) {
                morePopover.style.display = 'none';
                return;
            }
            const rect = moreBtn.getBoundingClientRect();
            morePopover.style.display = 'block';
            morePopover.style.top = `${rect.bottom + 8}px`;
            morePopover.style.right = '16px';
            
            // Sync states with active page
            const page = appState.pages[appState.activePageId];
            if (page) {
                const font = page.font || 'default';
                morePopover.querySelectorAll('.font-btn').forEach(btn => {
                    btn.classList.toggle('active', btn.getAttribute('data-font') === font);
                });
                const switchSmall = document.getElementById('switch-small-text');
                if (switchSmall) switchSmall.checked = !!page.smallText;
                const switchFull = document.getElementById('switch-full-width');
                if (switchFull) switchFull.checked = !!page.fullWidth;
                const switchLock = document.getElementById('switch-lock-page');
                if (switchLock) switchLock.checked = !!page.locked;
            }
        });
    }

    // Keyboard Shortcuts (Ctrl+Z, Ctrl+Y, Ctrl+K, Ctrl+B, Ctrl+I, Ctrl+D, Ctrl+L, Ctrl+N)
    document.addEventListener('keydown', (e) => {
        const isStandardInput = ['INPUT', 'TEXTAREA'].includes(e.target.tagName) && e.target.id !== 'page-title-input';
        if (isStandardInput) return;

        // Undo: Ctrl+Z (Cmd+Z)
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
            e.preventDefault();
            EditorHistory.undo();
            return;
        }
        // Redo: Ctrl+Y (Cmd+Y) or Ctrl+Shift+Z
        if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
            e.preventDefault();
            EditorHistory.redo();
            return;
        }
        // Delete current line / selected block: Ctrl+Shift+K (hoặc khi chọn khối nhấn Backspace/Delete)
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            const activeEl = document.activeElement;
            const currentWrapper = (typeof selectedBlockWrappers !== 'undefined' && selectedBlockWrappers && selectedBlockWrappers.length > 0)
                ? selectedBlockWrappers[0]
                : (activeEl ? activeEl.closest('.block-wrapper') : null);
            if (currentWrapper && elements.blockEditor && elements.blockEditor.contains(currentWrapper)) {
                EditorHistory.recordBeforeAction();
                const prev = currentWrapper.previousElementSibling || currentWrapper.nextElementSibling;
                if (typeof selectedBlockWrappers !== 'undefined' && selectedBlockWrappers && selectedBlockWrappers.length > 0) {
                    selectedBlockWrappers.forEach(w => w.remove());
                    clearBlockSelection();
                } else {
                    currentWrapper.remove();
                }
                if (prev) {
                    const nextContent = prev.querySelector('.block-content');
                    if (nextContent && nextContent.contentEditable !== 'false') setCaretAtStart(nextContent);
                } else {
                    focusFirstBlockOrCreate();
                }
                updateNumberPrefixes();
                triggerSave();
                EditorHistory.updateLastSnapshot();
                showToast('🗑️ Đã xóa dòng');
                return;
            }
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            openSearchModal();
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
            e.preventDefault();
            app.duplicateCurrentPage();
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'l') {
            e.preventDefault();
            app.copyPageLink();
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
            document.execCommand('bold', false, null);
            e.preventDefault();
            triggerSave();
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'i') {
            document.execCommand('italic', false, null);
            e.preventDefault();
            triggerSave();
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'u') {
            document.execCommand('underline', false, null);
            e.preventDefault();
            triggerSave();
        }
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'e') {
            const activeEl = document.activeElement;
            const isCell = activeEl && (activeEl.tagName === 'TH' || activeEl.tagName === 'TD');
            const wrapper = activeEl ? activeEl.closest('.block-wrapper') : null;
            if ((wrapper && wrapper.getAttribute('data-type') !== 'code') || isCell) {
                e.preventDefault();
                applyTechPillToSelection('amber');
            }
        }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'j') {
            e.preventDefault();
            if (typeof aiService !== 'undefined') aiService.toggleSidebar();
        }
        if (e.key === 'Escape' && document.body.classList.contains('ai-sidebar-open')) {
            if (typeof aiService !== 'undefined') aiService.toggleSidebar(false);
        }
    });

    // Modal Close Logic
    document.getElementById('search-modal').addEventListener('click', (e) => {
        if (e.target === document.getElementById('search-modal')) {
            document.getElementById('search-modal').style.display = 'none';
        }
    });

    // Click outside slash menu and popovers to close
    document.addEventListener('click', (e) => {
        if (!elements.slashMenu.contains(e.target)) {
            closeSlashMenu();
        }
        
        // Close popovers if clicked outside
        const emojiPicker = document.getElementById('emoji-picker');
        const coverPicker = document.getElementById('cover-picker');
        const morePopover = document.getElementById('more-popover');
        const sharePopover = document.getElementById('share-popover');
        if (emojiPicker && !emojiPicker.contains(e.target) && !e.target.closest('#add-icon-btn') && !e.target.closest('#page-icon')) {
            emojiPicker.style.display = 'none';
        }
        if (coverPicker && !coverPicker.contains(e.target) && !e.target.closest('#add-cover-btn') && !e.target.closest('.change-cover-btn')) {
            coverPicker.style.display = 'none';
        }
        if (sharePopover && !sharePopover.contains(e.target) && !e.target.closest('#topbar-share-btn')) {
            sharePopover.style.display = 'none';
        }
        if (morePopover && !morePopover.contains(e.target) && !e.target.closest('#topbar-more-btn')) {
            morePopover.style.display = 'none';
        }
    });

    initPopovers();
    initSidebarResizer();
    initMultiBlockSelection();

    // Nhấp vào khoảng trống thực sự bên dưới trang / khối để tự động tạo và đưa con trỏ xuống dòng
    // Chú ý: Tuyệt đối không nhảy xuống cuối trang khi người dùng đang bôi đen text, chọn khối,
    // hoặc bấm vào khoảng đệm/lề (margins) ở cạnh các dòng phía trên!
    const editorContainer = document.getElementById('editor-container');
    if (editorContainer) {
        editorContainer.addEventListener('click', (e) => {
            // 1. Không làm gì nếu người dùng đang bôi đen văn bản
            const sel = window.getSelection();
            if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
                return;
            }

            // 2. Không làm gì nếu đang chọn nhiều khối bằng kéo chuột / phím tắt
            if (typeof selectedBlockWrappers !== 'undefined' && selectedBlockWrappers && selectedBlockWrappers.length > 0) {
                return;
            }

            // 3. Không xử lý nếu click trúng vào khối nội dung hoặc các phần tử tương tác
            if (e.target.closest('.block-wrapper, .block-content, .block-handle, button, input, textarea, .notion-floating-toolbar, .table-block-container, .code-block-shell, .embed-block-container, .popover, .modal')) {
                return;
            }

            // 4. Chỉ xử lý khi click vào chính container hoặc page-content hoặc block-editor
            if (e.target !== editorContainer && !e.target.classList.contains('page-content') && e.target !== elements.blockEditor) {
                return;
            }

            if (!elements.blockEditor) return;
            const allWrappers = Array.from(elements.blockEditor.querySelectorAll('.block-wrapper'));
            if (allWrappers.length === 0) {
                focusFirstBlockOrCreate();
                return;
            }

            const last = allWrappers[allWrappers.length - 1];
            if (!last) {
                focusFirstBlockOrCreate();
                return;
            }

            // 5. CỰC KỲ QUAN TRỌNG: Chỉ kích hoạt khi click THỰC SỰ NẰM BÊN DƯỚI mép đáy của khối cuối cùng!
            // Nếu click ở lề trái/phải hay khoảng trống ngang hàng với các khối bên trên, TUYỆT ĐỐI không nhảy về cuối trang.
            const lastRect = last.getBoundingClientRect();
            if (e.clientY <= lastRect.bottom + 20) {
                return;
            }

            const lastType = last.getAttribute('data-type');
            if (['table', 'code', 'math', 'image', 'divider', 'toc', 'embed'].includes(lastType)) {
                const newBlock = createBlockElement('text', '', generateId(), 0);
                elements.blockEditor.appendChild(newBlock);
                const c = newBlock.querySelector('.block-content');
                if (c) {
                    c.focus();
                    setCaretAtEnd(c);
                }
                triggerSave();
                return;
            }

            const lastContent = last.querySelector('.block-content');
            const text = lastContent ? (lastContent.innerText || '').trim() : '';
            if (!text && lastContent && lastContent.contentEditable !== 'false') {
                lastContent.focus();
                setCaretAtEnd(lastContent);
            } else {
                const newBlock = createBlockElement('text', '', generateId(), 0);
                elements.blockEditor.appendChild(newBlock);
                const c = newBlock.querySelector('.block-content');
                if (c) {
                    c.focus();
                    setCaretAtEnd(c);
                }
                triggerSave();
            }
        });
    }

    // Initialize Slash menu clicks
    document.querySelectorAll('.slash-menu-item').forEach(item => {
        item.addEventListener('click', (e) => {
            const type = item.getAttribute('data-type');
            applySlashCommand(type);
        });
    });

    initFloatingToolbar();
    vocab.initVocab();
    initImageModal();
    initImageLightbox();
    initEditorDragDrop();

    // Flashcard Keyboard Shortcuts
    document.addEventListener('keydown', (e) => {
        const flashcardView = document.getElementById('vocab-flashcard-view');
        const isTyping = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName);
        if (flashcardView && flashcardView.style.display !== 'none' && !isTyping) {
            if (e.key === ' ' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                e.preventDefault();
                vocab.flipCurrentCard();
            } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                vocab.prevCard();
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                vocab.nextCard();
            } else if (e.key === '1') {
                vocab.markCard(false);
            } else if (e.key === '2') {
                vocab.markCard(true);
            }
        }
    });

    // Load initial data
    loadPages();

    // Flush any pending unsaved edits when leaving or backgrounding the tab
    window.addEventListener('beforeunload', () => flushPendingSave(true));
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
            flushPendingSave(true);
        }
    });
}

function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    elements.themeToggle.innerHTML = theme === 'dark' ? '<i class="ri-moon-line"></i>' : '<i class="ri-sun-line"></i>';
    if (typeof refreshAllEmbedThemes === 'function') refreshAllEmbedThemes();
}

// --- DATA MANAGEMENT ---
// Fake ID generator
function generateId() {
    return Math.random().toString(36).substr(2, 9);
}

function createNewPage() {
    const id = generateId();
    appState.pages[id] = {
        id: id,
        title: '',
        icon: '📄',
        user: appState.currentUser || 'school',
        blocks: [{ id: generateId(), type: 'text', content: '' }]
    };
    openPage(id);
    saveToStorage();
    renderSidebar();
}

function showCloudLoadingPlaceholder() {
    if (elements.pageTitleInput) elements.pageTitleInput.value = '';
    if (elements.blockEditor) {
        elements.blockEditor.innerHTML = `
            <div class="cloud-loading-banner" style="text-align: center; padding: 60px 20px; color: var(--text-secondary);">
                <i class="ri-refresh-line ri-spin" style="font-size: 36px; display: block; margin-bottom: 12px; color: var(--accent-color);"></i>
                <div style="font-size: 16px; font-weight: 500;">Đang kết nối và tải ghi chú từ Cloud...</div>
                <div style="font-size: 13px; margin-top: 6px; opacity: 0.7;">Dữ liệu sẽ hiển thị ngay khi đồng bộ xong</div>
            </div>
        `;
    }
}

function createDefaultWelcomePage() {
    const defaultId = generateId();
    appState.pages[defaultId] = {
        id: defaultId,
        title: 'Welcome to School NoteBook',
        icon: '👋',
        user: 'school',
        blocks: [
            { id: generateId(), type: 'h1', content: 'Chào mừng bạn!' },
            { id: generateId(), type: 'text', content: 'Gõ / để mở menu lệnh.' }
        ]
    };
    saveToStorage();
    renderSidebar();
    openPage(defaultId);
}

function createWaterWelcomePage() {
    const defaultId = 'page_water_welcome';
    const now = new Date().toISOString();
    appState.pages[defaultId] = {
        id: defaultId,
        title: 'Không gian làm việc WATER 💧',
        icon: '💧',
        cover: null,
        font: 'default',
        smallText: false,
        fullWidth: false,
        locked: false,
        user: 'water',
        tags: ['water', 'nhanh-2'],
        source: 'app',
        inbox: false,
        createdAt: now,
        updatedAt: now,
        blocks: [
            { id: generateId(), type: 'h1', content: 'Chào mừng đến với USER WATER 💧' },
            { id: generateId(), type: 'text', content: 'Đây là không gian làm việc và ghi chép độc lập thứ 2 của bạn. Toàn bộ ghi chú, kho từ vựng và Mini Note tại đây hoàn toàn tách biệt với USER SCHOOL.' },
            { id: generateId(), type: 'callout', content: '💡 Bạn có thể chuyển đổi nhanh giữa SCHOOL 🏫 và WATER 💧 từ menu góc trên bên trái bất kỳ lúc nào.' },
            { id: generateId(), type: 'todo', content: 'Viết ghi chú đầu tiên cho nhánh Water', checked: false },
            { id: generateId(), type: 'todo', content: 'Mở Mini Note và chọn nhánh WATER để thử gửi ghi chú nhanh', checked: false }
        ]
    };
    savePagesToStorage();
    renderSidebar();
    openPage(defaultId);
}

function savePagesToStorage() {
    const key = getPagesStorageKey();
    localStorage.setItem(key, JSON.stringify(appState.pages));
    if (appState.currentUser === 'school') {
        localStorage.setItem('schooldb_pages', JSON.stringify(appState.pages));
    }
}

function loadPages() {
    initUserBranchMigration();
    updateWorkspaceProfileUI();
    const user = appState.currentUser || 'school';
    const key = getPagesStorageKey(user);
    let stored = localStorage.getItem(key);
    let parsed = null;
    if (stored) {
        try {
            parsed = JSON.parse(stored);
        } catch (e) {
            console.warn('Lỗi đọc local pages:', e);
        }
    }

    // Nếu user là school mà dữ liệu rỗng hoặc không có trang nào, phục hồi ngay từ schooldb_pages
    if ((!parsed || typeof parsed !== 'object' || Object.keys(parsed).length === 0) && user === 'school') {
        const legacy = localStorage.getItem('schooldb_pages');
        if (legacy) {
            try {
                const lp = JSON.parse(legacy);
                if (lp && typeof lp === 'object' && Object.keys(lp).length > 0) {
                    parsed = lp;
                    localStorage.setItem('schooldb_school_pages', legacy);
                }
            } catch (e) {}
        }
    }

    const deletedMap = getDeletedPagesMap();
    let hasLocalPages = false;
    if (parsed && typeof parsed === 'object') {
        let pruned = false;
        Object.keys(deletedMap).forEach(id => {
            if (parsed[id]) {
                delete parsed[id];
                pruned = true;
            }
        });
        if (pruned) {
            savePagesToStorage();
        }
        if (Object.keys(parsed).length > 0) {
            appState.pages = parsed;
            hasLocalPages = true;
            renderSidebar();
            const savedActive = localStorage.getItem(getUserStorageKeys(user).activePage);
            const targetPageId = (savedActive && appState.pages[savedActive]) ? savedActive : Object.keys(appState.pages)[0];
            if (targetPageId) openPage(targetPageId);
        }
    }

    if (!hasLocalPages) {
        if (user === 'water') {
            createWaterWelcomePage();
        } else if (!db) {
            createDefaultWelcomePage();
        } else {
            showCloudLoadingPlaceholder();
        }
    }

    const wsEl = document.querySelector('.workspace-name');
    if (wsEl) {
        const savedWs = localStorage.getItem(getWorkspaceStorageKey(user));
        const defaultWs = user === 'water' ? 'S-Note (Water)' : 'S-Note';
        wsEl.textContent = (!savedWs || savedWs === 'School NoteBook' || savedWs === 'Water NoteBook') ? defaultWs : savedWs;
    }
    
    // Realtime sync from cloud + cross-tab sync (Mini Note on same device)
    startCloudSync();
    startLocalSync();
    setupNetworkSyncListeners();
}

// --- REALTIME SYNC ---
// Nhận ghi chú từ Firestore theo thời gian thực. Ghi chú định dạng cũ ({title, content})
// do Mini Note / CLI cũ gửi lên sẽ được chuyển sang blocks và ghi đè lại lên Cloud.
function isEditingActivePage() {
    const ae = document.activeElement;
    return !!ae && (ae === elements.pageTitleInput || (elements.blockEditor && elements.blockEditor.contains(ae)));
}

function preserveLocalToggleCollapsedStates(localPage, remotePage) {
    if (!localPage || !Array.isArray(localPage.blocks) || !remotePage || !Array.isArray(remotePage.blocks)) return;
    const localCollapsedById = {};
    localPage.blocks.forEach(b => {
        if (b && b.id && (b.type === 'toggle' || (b.type && b.type.startsWith('toggle-')))) {
            localCollapsedById[b.id] = !!b.collapsed;
        }
    });
    remotePage.blocks.forEach(b => {
        if (b && b.id && Object.prototype.hasOwnProperty.call(localCollapsedById, b.id)) {
            b.collapsed = localCollapsedById[b.id];
        }
    });
}

function startCloudSync() {
    if (!db) {
        updateSyncStatusUI('local-only');
        return;
    }

    updateSyncStatusUI(navigator.onLine ? 'syncing' : 'offline', navigator.onLine ? 'Đang kết nối Cloud...' : 'Offline (Lưu máy)');

    // 0. Lắng nghe danh sách trang đã xóa từ các thiết bị khác (tombstone) theo User
    const metaDoc = (appState.currentUser === 'water') ? 'deleted_pages_water' : 'deleted_pages';
    db.collection('meta').doc(metaDoc).onSnapshot(docSnap => {
        if (!docSnap.exists) return;
        const remoteDeleted = docSnap.data() || {};
        const merged = Object.assign({}, getDeletedPagesMap(), remoteDeleted);
        saveDeletedPagesMap(merged);

        let removedAny = false;
        let activeRemoved = false;
        Object.keys(remoteDeleted).forEach(id => {
            if (appState.pages[id]) {
                delete appState.pages[id];
                delete lastCloudSyncedSignature[id];
                pendingCloudPageIds.delete(id);
                removedAny = true;
                if (id === appState.activePageId) activeRemoved = true;
            }
        });
        if (removedAny) {
            savePagesToStorage();
            renderSidebar();
            if (activeRemoved) openFirstPageOrCreate();
        }
    }, err => console.warn('deleted_pages sync warning:', err));

    // 1. Sync ghi chú (notes) theo User hiện tại
    db.collection('notes').onSnapshot(snapshot => {
        const fromCache = !!(snapshot.metadata && snapshot.metadata.fromCache);
        const deletedMap = getDeletedPagesMap();
        let sidebarDirty = false;
        let activeDirty = false;
        let newInbox = 0;

        // 1.0 Quét toàn bộ documents của User hiện tại để đảm bảo nạp đủ mọi ghi chú từ Cloud
        snapshot.docs.forEach(doc => {
            if (doc.metadata && doc.metadata.hasPendingWrites) return;
            const docData = doc.data() || {};
            const docUser = (docData.user && ['school', 'water'].includes(docData.user)) ? docData.user : 'school';
            if (docUser !== appState.currentUser) return; // Bỏ qua ghi chú của user khác
            if (deletedMap[doc.id]) return;

            // Nếu local chưa có trang này, nạp ngay
            if (!appState.pages[doc.id]) {
                const result = NoteSchema.normalizeRemoteNote(doc.id, docData);
                if (result && result.page) {
                    const page = result.page;
                    appState.pages[doc.id] = Object.assign({}, page, { syncedToCloud: true });
                    lastCloudSyncedSignature[doc.id] = getPageContentSignature(appState.pages[doc.id]);
                    sidebarDirty = true;
                    if (!appState.activePageId) {
                        appState.activePageId = doc.id;
                        activeDirty = true;
                    }
                }
            }
        });

        snapshot.docChanges().forEach(change => {
            const doc = change.doc;
            if (doc.metadata.hasPendingWrites) return; // echo of our own local write

            const docData = doc.data() || {};
            const docUser = (docData.user && ['school', 'water'].includes(docData.user)) ? docData.user : 'school';
            if (docUser !== appState.currentUser) return; // Bỏ qua ghi chú của user khác!

            if (deletedMap[doc.id]) {
                if (change.type !== 'removed' && !fromCache) {
                    db.collection('notes').doc(doc.id).delete().catch(() => {});
                }
                if (appState.pages[doc.id]) {
                    delete appState.pages[doc.id];
                    delete lastCloudSyncedSignature[doc.id];
                    pendingCloudPageIds.delete(doc.id);
                    sidebarDirty = true;
                    if (doc.id === appState.activePageId) activeDirty = true;
                }
                return;
            }

            if (change.type === 'removed') {
                if (appState.pages[doc.id]) {
                    delete appState.pages[doc.id];
                    delete lastCloudSyncedSignature[doc.id];
                    pendingCloudPageIds.delete(doc.id);
                    sidebarDirty = true;
                    if (doc.id === appState.activePageId) activeDirty = true;
                }
                return;
            }

            const result = NoteSchema.normalizeRemoteNote(doc.id, doc.data());
            if (!result) return;
            const page = result.page;
            const existed = !!appState.pages[page.id];

            if (result.migrated && !fromCache) {
                db.collection('notes').doc(doc.id).set(pageToCloud(page))
                    .catch(err => console.warn('Migration write failed:', err));
            }

            // Không ghi đè trang đang được gõ dở hoặc đang chờ lưu cục bộ
            if (page.id === appState.activePageId && (isEditingActivePage() || hasPendingLocalSave || pendingCloudPageIds.has(page.id))) {
                if (appState.pages[page.id]) appState.pages[page.id].syncedToCloud = true;
                return;
            }

            const existingLocal = appState.pages[page.id];
            preserveLocalToggleCollapsedStates(existingLocal, page);
            appState.pages[page.id] = Object.assign({}, existingLocal || {}, page, { syncedToCloud: true });
            lastCloudSyncedSignature[page.id] = getPageContentSignature(appState.pages[page.id]);
            sidebarDirty = true;
            
            // Cập nhật trang đang mở: nếu trùng activePageId, hoặc chưa mở trang nào hợp lệ
            if (page.id === appState.activePageId || !appState.activePageId || !appState.pages[appState.activePageId]) {
                activeDirty = true;
                if (!appState.activePageId || !appState.pages[appState.activePageId]) {
                    appState.activePageId = page.id;
                }
            }
            if (!existed && page.inbox && change.type === 'added' && cloudSyncReady) newInbox++;
        });

        // Chỉ đối chiếu xóa trang & đẩy trang thiếu sau khi nhận snapshot thực từ Cloud server
        if (!fromCache) {
            const currentDocs = snapshot.docs.filter(d => {
                const u = (d.data() && d.data().user) ? d.data().user : 'school';
                return u === appState.currentUser;
            });
            const cloudIds = new Set(currentDocs.map(d => d.id));
            Object.keys(appState.pages).forEach(id => {
                if (!cloudIds.has(id)) {
                    const p = appState.pages[id];
                    const shouldPrune = !!(
                        deletedMap[id] ||
                        (p && p.syncedToCloud) ||
                        (p && isBlankPage(p) && id !== appState.activePageId)
                    );
                    if (shouldPrune) {
                        delete appState.pages[id];
                        delete lastCloudSyncedSignature[id];
                        pendingCloudPageIds.delete(id);
                        sidebarDirty = true;
                        if (id === appState.activePageId) activeDirty = true;
                    }
                }
            });

            if (snapshot.empty && Object.keys(appState.pages).length === 0) {
                if (appState.currentUser === 'water') createWaterWelcomePage();
                else createDefaultWelcomePage();
                cloudInitialServerSyncDone = true;
                cloudSyncReady = true;
                updateSyncStatusUI(navigator.onLine ? 'synced' : 'offline');
                return;
            }

            if (!cloudInitialServerSyncDone) {
                cloudInitialServerSyncDone = true;
                pushLocalMissingPagesToCloud(cloudIds);
            }
        } else if (!navigator.onLine && snapshot.empty && Object.keys(appState.pages).length === 0) {
            if (appState.currentUser === 'water') createWaterWelcomePage();
            else createDefaultWelcomePage();
        }

        if (sidebarDirty) {
            savePagesToStorage();
            renderSidebar();
        }
        if (activeDirty) {
            if (appState.pages[appState.activePageId]) openPage(appState.activePageId);
            else openFirstPageOrCreate();
        }
        if (newInbox > 0) showToast(`📥 ${newInbox} ghi chú mới từ Mini Note`);
        
        cloudSyncReady = true;
        if (!navigator.onLine) {
            updateSyncStatusUI('offline');
        } else if (fromCache) {
            updateSyncStatusUI('syncing', 'Đang đồng bộ Cloud...');
        } else if (!isCloudWriteInFlight && pendingCloudPageIds.size === 0) {
            updateSyncStatusUI('synced');
        }
    }, err => {
        console.error('Firebase realtime error:', err);
        updateSyncStatusUI('error');
    });

    // 2. Đồng bộ Kho từ vựng hai chiều (vocab_items) theo User
    db.collection('vocab_items').onSnapshot(snapshot => {
        let vocabDirty = false;

        snapshot.docs.forEach(doc => {
            if (doc.metadata && doc.metadata.hasPendingWrites) return;
            const data = doc.data() || {};
            const itemUser = (data && data.user) ? data.user : 'school';
            if (itemUser !== appState.currentUser) return;
            if (data.word && !vocab.items.some(i => i.id === doc.id)) {
                vocab.items.push(Object.assign({}, data, { id: doc.id }));
                vocabDirty = true;
            }
        });

        snapshot.docChanges().forEach(change => {
            if (change.doc.metadata.hasPendingWrites) return;
            const id = change.doc.id;
            const data = change.doc.data();
            const itemUser = (data && data.user) ? data.user : 'school';
            if (itemUser !== appState.currentUser) return; // Bỏ qua từ vựng của user khác!

            if (change.type === 'removed') {
                const idx = vocab.items.findIndex(i => i.id === id);
                if (idx !== -1) {
                    vocab.items.splice(idx, 1);
                    vocabDirty = true;
                }
            } else if (change.type === 'added' || change.type === 'modified') {
                if (data && data.word) {
                    const existingIdx = vocab.items.findIndex(i => i.id === id);
                    if (existingIdx !== -1) {
                        vocab.items[existingIdx] = Object.assign({}, vocab.items[existingIdx], data);
                    } else {
                        vocab.items.unshift(data);
                    }
                    vocabDirty = true;
                }
            }
        });
        if (vocabDirty) {
            vocab.save();
            vocab.renderGrid();
            if (vocab.currentView === 'flashcard') vocab.initDeck();
        }
    }, err => console.warn('vocab_items sync warning:', err));

    // 3. Từ vựng gửi từ Mini Note ở thiết bị khác (vocab_inbox trung chuyển)
    db.collection('vocab_inbox').onSnapshot(snapshot => {
        let added = 0;
        snapshot.docChanges().forEach(change => {
            if (change.type !== 'added' || change.doc.metadata.hasPendingWrites) return;
            const data = change.doc.data();
            const inboxUser = (data && data.user) ? data.user : 'school';
            if (inboxUser !== appState.currentUser) return;

            if (data && data.word && !vocab.items.some(i => i.id === data.id)) {
                const item = Object.assign(NoteSchema.makeVocabItem(data), data.id ? { id: data.id } : {}, { user: appState.currentUser });
                vocab.items.unshift(item);
                added++;
                db.collection('vocab_items').doc(item.id).set(item).catch(() => {});
            }
            change.doc.ref.delete().catch(() => {});
        });
        if (added) {
            vocab.save();
            vocab.renderGrid();
            if (vocab.currentView === 'flashcard') vocab.initDeck();
            showToast(`📥 ${added} từ vựng mới từ Mini Note`);
        }
    }, err => console.warn('vocab_inbox sync warning:', err));
}

async function pushLocalMissingPagesToCloud(cloudIds = null) {
    if (!db || !navigator.onLine) return;
    try {
        const deletedMap = getDeletedPagesMap();
        const localPageIds = Object.keys(appState.pages);
        if (localPageIds.length === 0) return;
        
        const batch = db.batch();
        const pushedPages = [];
        let batchCount = 0;
        for (const id of localPageIds) {
            const page = appState.pages[id];
            if (!page || deletedMap[id]) continue;
            if (cloudIds && cloudIds.has(id)) continue;
            if (page.syncedToCloud) continue;
            if (isBlankPage(page)) continue;
            batch.set(db.collection('notes').doc(id), pageToCloud(page), { merge: true });
            pushedPages.push(page);
            batchCount++;
            if (batchCount >= 400) break;
        }
        if (batchCount > 0) {
            await batch.commit();
            pushedPages.forEach(p => {
                p.syncedToCloud = true;
                lastCloudSyncedSignature[p.id] = getPageContentSignature(p);
            });
            localStorage.setItem('schooldb_pages', JSON.stringify(appState.pages));
        }

        if (vocab && Array.isArray(vocab.items) && vocab.items.length > 0) {
            const vBatch = db.batch();
            let vCount = 0;
            vocab.items.forEach(item => {
                if (item && item.id && item.word) {
                    vBatch.set(db.collection('vocab_items').doc(item.id), item, { merge: true });
                    vCount++;
                    if (vCount >= 400) return;
                }
            });
            if (vCount > 0) {
                await vBatch.commit();
            }
        }
    } catch (e) {
        console.warn('pushLocalMissingPagesToCloud warning:', e);
    }
}

async function syncAllToCloud(silent = false) {
    if (!db) {
        if (!silent) showToast('⚠️ Chưa cấu hình Firebase Cloud');
        return;
    }
    if (!navigator.onLine) {
        if (!silent) showToast('📡 Đang ngoại tuyến. Dữ liệu đã lưu an toàn trên máy.');
        updateSyncStatusUI('offline');
        return;
    }

    flushPendingSave(false);
    updateSyncStatusUI('syncing', 'Đang đồng bộ...');
    try {
        const deletedMap = getDeletedPagesMap();
        const pageIds = Object.keys(appState.pages);
        const batch = db.batch();
        const syncedPages = [];
        let count = 0;
        for (const id of pageIds) {
            const page = appState.pages[id];
            if (!page || deletedMap[id]) continue;
            if (isBlankPage(page) && !page.syncedToCloud) continue;
            const sig = getPageContentSignature(page);
            if (silent && sig === lastCloudSyncedSignature[id]) continue;
            batch.set(db.collection('notes').doc(id), pageToCloud(page), { merge: true });
            syncedPages.push({ page, sig });
            count++;
            if (count >= 400) break;
        }

        if (vocab && Array.isArray(vocab.items)) {
            vocab.items.forEach(item => {
                if (item && item.id && item.word) {
                    batch.set(db.collection('vocab_items').doc(item.id), item, { merge: true });
                }
            });
        }

        if (count > 0 || (vocab && Array.isArray(vocab.items) && vocab.items.length > 0)) {
            await batch.commit();
        }
        syncedPages.forEach(({ page, sig }) => {
            page.syncedToCloud = true;
            lastCloudSyncedSignature[page.id] = sig;
            pendingCloudPageIds.delete(page.id);
        });
        localStorage.setItem('schooldb_pages', JSON.stringify(appState.pages));
        updateSyncStatusUI('synced');
        broadcastLocalChange('pages-updated', { count });
        broadcastLocalChange('vocab-updated');
        if (!silent) {
            showToast(`☁️ Đã đồng bộ ${count} ghi chú & ${vocab.items.length} từ vựng lên Cloud!`);
        }
    } catch (err) {
        console.error('Manual sync error:', err);
        updateSyncStatusUI('error');
        if (!silent) showToast('❌ Lỗi đồng bộ: ' + (err.message || 'Thử lại'));
    }
}

function setupNetworkSyncListeners() {
    window.addEventListener('online', () => {
        console.log('Network connected. Resuming cloud sync...');
        showToast('🌐 Đã có mạng trở lại! Đang tự động đồng bộ...');
        updateSyncStatusUI('syncing', 'Đang đồng bộ...');
        if (db && typeof db.enableNetwork === 'function') {
            db.enableNetwork().catch(() => {});
        }
        syncAllToCloud(true);
    });

    window.addEventListener('offline', () => {
        console.log('Network disconnected.');
        showToast('📡 Đang ngoại tuyến. Dữ liệu sẽ lưu trên máy và đồng bộ khi có mạng.');
        updateSyncStatusUI('offline');
    });
}

// Mini Note mở cùng trình duyệt ghi thẳng vào localStorage → cập nhật ngay, kể cả khi offline
function startLocalSync() {
    const reloadPagesFromStorage = () => {
        try {
            const user = appState.currentUser || 'school';
            const key = getPagesStorageKey(user);
            let raw = localStorage.getItem(key);
            if (!raw && user === 'school') {
                raw = localStorage.getItem('schooldb_pages');
            }
            const stored = JSON.parse(raw || '{}');
            const deletedMap = getDeletedPagesMap();
            Object.keys(deletedMap).forEach(id => { delete stored[id]; });
            const activeId = appState.activePageId;
            const editing = isEditingActivePage();
            const activeCopy = appState.pages[activeId];
            appState.pages = stored;
            if (editing && activeCopy && !deletedMap[activeId]) appState.pages[activeId] = activeCopy;
            renderSidebar();
            if (!editing) {
                if (appState.pages[activeId]) openPage(activeId);
                else openFirstPageOrCreate();
            }
        } catch (e) { console.warn('Local sync failed:', e); }
    };
    const reloadVocab = () => {
        vocab.initVocab();
    };

    window.addEventListener('storage', (e) => {
        const u = appState.currentUser || 'school';
        const userKeys = getUserStorageKeys(u);
        if (e.key === userKeys.pages || e.key === 'schooldb_pages' || e.key === userKeys.deleted || e.key === DELETED_PAGES_KEY) {
            reloadPagesFromStorage();
        }
        if (e.key === userKeys.vocab || e.key === 'schooldb_vocab_items') {
            reloadVocab();
        }
        if (e.key === CURRENT_USER_KEY && e.newValue && e.newValue !== appState.currentUser) {
            app.switchUser(e.newValue);
        }
        if (e.key === 'theme' && e.newValue) {
            appState.theme = e.newValue;
            applyTheme(appState.theme);
        }
    });

    if ('BroadcastChannel' in window) {
        const ch = new BroadcastChannel(NoteSchema.CHANNEL);
        ch.onmessage = (e) => {
            if (!e.data) return;
            if (e.data.user && e.data.user !== appState.currentUser) {
                return; // Thuộc nhánh khác, bỏ qua
            }
            if (e.data.type === 'pages-updated') {
                reloadPagesFromStorage();
                if (e.data.count) showToast(`📥 ${e.data.count} ghi chú mới từ Mini Note`);
            }
            if (e.data.type === 'pages-deleted' && Array.isArray(e.data.ids)) {
                const map = getDeletedPagesMap();
                const now = Date.now();
                e.data.ids.forEach(id => { map[id] = now; });
                saveDeletedPagesMap(map);
                reloadPagesFromStorage();
            }
            if (e.data.type === 'vocab-updated') {
                reloadVocab();
                if (e.data.count) showToast(`📚 Đã thêm ${e.data.count} từ vựng từ Mini Note`);
            }
        };
    }
}

function openFirstPageOrCreate() {
    const firstId = Object.keys(appState.pages)[0];
    if (firstId) openPage(firstId);
    else createNewPage();
}

function pageToCloud(pageData) {
    return {
        id: pageData.id,
        title: pageData.title || '',
        icon: pageData.icon || '📄',
        cover: pageData.cover || null,
        font: pageData.font || 'default',
        smallText: !!pageData.smallText,
        fullWidth: !!pageData.fullWidth,
        locked: !!pageData.locked,
        blocks: pageData.blocks || [],
        tags: pageData.tags || [],
        source: pageData.source || 'app',
        user: pageData.user || appState.currentUser || 'school',
        inbox: !!pageData.inbox,
        createdAt: pageData.createdAt || new Date().toISOString(),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
}

// --- EDITOR HISTORY (UNDO / REDO SYSTEM) ---
const EditorHistory = {
    undoStack: [],
    redoStack: [],
    maxHistory: 60,
    isApplying: false,
    lastTypingTime: 0,
    lastTypingBlockId: null,
    lastSavedSnapshot: null,
    saveSnapTimeout: null,

    createSnapshot() {
        if (!appState.activePageId) return null;
        return {
            pageId: appState.activePageId,
            title: elements.pageTitleInput ? elements.pageTitleInput.value : '',
            blocks: serializeBlocks(),
            activeBlockId: activeBlockId || null
        };
    },

    init() {
        this.undoStack = [];
        this.redoStack = [];
        this.lastTypingTime = 0;
        this.lastTypingBlockId = null;
        this.lastSavedSnapshot = this.createSnapshot();
    },

    recordBeforeAction() {
        if (this.isApplying) return;
        if (!this.lastSavedSnapshot) {
            this.lastSavedSnapshot = this.createSnapshot();
        }
        if (this.lastSavedSnapshot && this.lastSavedSnapshot.blocks) {
            const last = this.undoStack[this.undoStack.length - 1];
            const isDup = last && 
                last.pageId === this.lastSavedSnapshot.pageId && 
                last.title === this.lastSavedSnapshot.title && 
                JSON.stringify(last.blocks) === JSON.stringify(this.lastSavedSnapshot.blocks);
            if (!isDup) {
                this.undoStack.push(this.lastSavedSnapshot);
                if (this.undoStack.length > this.maxHistory) this.undoStack.shift();
            }
        }
        this.redoStack = [];
    },

    updateLastSnapshot() {
        if (this.isApplying) return;
        this.lastSavedSnapshot = this.createSnapshot();
    },

    recordTyping(e) {
        if (this.isApplying) return;
        const now = Date.now();
        const data = e && e.data;
        const isWordBoundary = (data === ' ' || data === '.' || data === ',' || data === '!' || data === '?');
        const isNewBurst = isWordBoundary || (now - this.lastTypingTime > 600) || (this.lastTypingBlockId !== activeBlockId);
        if (isNewBurst) {
            this.recordBeforeAction();
        }
        this.lastTypingTime = now;
        this.lastTypingBlockId = activeBlockId;
        clearTimeout(this.saveSnapTimeout);
        this.saveSnapTimeout = setTimeout(() => {
            this.updateLastSnapshot();
        }, 300);
    },

    record(force = false, e = null) {
        if (force) {
            this.recordBeforeAction();
            setTimeout(() => this.updateLastSnapshot(), 0);
        } else {
            this.recordTyping(e);
        }
    },

    applyState(state) {
        if (!state || state.pageId !== appState.activePageId) return;
        this.isApplying = true;
        try {
            if (elements.pageTitleInput) {
                elements.pageTitleInput.value = state.title || '';
                updatePageTitle(state.title);
            }
            renderBlocks(state.blocks || []);
            if (appState.pages[appState.activePageId]) {
                appState.pages[appState.activePageId].title = state.title || '';
                appState.pages[appState.activePageId].blocks = state.blocks || [];
            }
            clearBlockSelection();
            updateNumberPrefixes();
            saveToStorage();

            if (state.activeBlockId) {
                const targetWrapper = document.querySelector(`.block-wrapper[data-id="${state.activeBlockId}"]`);
                if (targetWrapper) {
                    const contentEl = targetWrapper.querySelector('.block-content');
                    if (contentEl && contentEl.contentEditable !== 'false') {
                        setCaretAtEnd(contentEl);
                    }
                }
            }
            this.lastSavedSnapshot = state;
        } finally {
            this.isApplying = false;
        }
    },

    undo() {
        if (this.undoStack.length === 0) {
            showToast('ℹ️ Không có thao tác trước đó để hoàn tác');
            return;
        }
        const current = this.createSnapshot();
        if (current) this.redoStack.push(current);

        const prev = this.undoStack.pop();
        if (prev) {
            this.applyState(prev);
            showToast('↩️ Đã hoàn tác (Ctrl+Z)');
        }
    },

    redo() {
        if (this.redoStack.length === 0) {
            showToast('ℹ️ Không có thao tác nào để làm lại');
            return;
        }
        const current = this.createSnapshot();
        if (current) this.undoStack.push(current);

        const next = this.redoStack.pop();
        if (next) {
            this.applyState(next);
            showToast('↪️ Đã làm lại (Ctrl+Y)');
        }
    }
};

let saveTimeout;
function syncActivePageFromDom() {
    if (!appState.activePageId || !appState.pages[appState.activePageId]) return false;
    if (elements.blockEditor && elements.blockEditor.querySelector('.cloud-loading-banner')) return false;
    appState.pages[appState.activePageId].title = elements.pageTitleInput ? elements.pageTitleInput.value : '';
    appState.pages[appState.activePageId].blocks = serializeBlocks();
    return true;
}

function saveLocalToggleStateOnly() {
    clearTimeout(localViewStateTimeout);
    localViewStateTimeout = setTimeout(() => {
        localViewStateTimeout = null;
        if (!appState.activePageId || !appState.pages[appState.activePageId] || !elements.blockEditor) return;
        const page = appState.pages[appState.activePageId];
        if (!Array.isArray(page.blocks)) return;

        const collapsedMap = {};
        elements.blockEditor.querySelectorAll('.block-wrapper').forEach(w => {
            const bid = w.getAttribute('data-id');
            const btype = w.getAttribute('data-type') || '';
            if (bid && (btype === 'toggle' || btype.startsWith('toggle-'))) {
                const icon = w.querySelector('.toggle-icon');
                const isCol = w.getAttribute('data-collapsed') === 'true' || (icon && !icon.classList.contains('open'));
                collapsedMap[bid] = !!isCol;
            }
        });
        page.blocks.forEach(b => {
            if (b && (b.type === 'toggle' || (b.type && b.type.startsWith('toggle-')))) {
                if (Object.prototype.hasOwnProperty.call(collapsedMap, b.id)) {
                    b.collapsed = collapsedMap[b.id];
                }
            }
        });
        localStorage.setItem('schooldb_pages', JSON.stringify(appState.pages));
    }, 300);
}

function flushPendingSave(immediateCloud = false) {
    if (localViewStateTimeout) {
        clearTimeout(localViewStateTimeout);
        localViewStateTimeout = null;
        if (appState.activePageId && appState.pages[appState.activePageId] && elements.blockEditor && !elements.blockEditor.querySelector('.cloud-loading-banner')) {
            const page = appState.pages[appState.activePageId];
            if (Array.isArray(page.blocks)) {
                const collapsedMap = {};
                elements.blockEditor.querySelectorAll('.block-wrapper').forEach(w => {
                    const bid = w.getAttribute('data-id');
                    const btype = w.getAttribute('data-type') || '';
                    if (bid && (btype === 'toggle' || btype.startsWith('toggle-'))) {
                        const icon = w.querySelector('.toggle-icon');
                        collapsedMap[bid] = w.getAttribute('data-collapsed') === 'true' || (icon && !icon.classList.contains('open'));
                    }
                });
                page.blocks.forEach(b => {
                    if (b && Object.prototype.hasOwnProperty.call(collapsedMap, b.id)) {
                        b.collapsed = collapsedMap[b.id];
                    }
                });
                localStorage.setItem('schooldb_pages', JSON.stringify(appState.pages));
            }
        }
    }

    if (hasPendingLocalSave || saveTimeout) {
        clearTimeout(saveTimeout);
        saveTimeout = null;
        hasPendingLocalSave = false;
        if (syncActivePageFromDom()) {
            refreshToc();
            saveToStorage(immediateCloud);
        }
    } else if (immediateCloud && pendingCloudPageIds.size > 0) {
        clearTimeout(firebaseSyncTimeout);
        flushCloudWriteQueue();
    }
}

function triggerSave() {
    hasPendingLocalSave = true;
    updateSyncStatusUI('saving');
    clearTimeout(saveTimeout);

    saveTimeout = setTimeout(() => {
        saveTimeout = null;
        hasPendingLocalSave = false;
        syncActivePageFromDom();
        refreshToc();
        saveToStorage(false);
    }, 250);
}

function flushCloudWriteQueue() {
    if (!db) return;
    if (!navigator.onLine) {
        updateSyncStatusUI('offline');
        return;
    }
    if (isCloudWriteInFlight) {
        cloudWriteReschedule = true;
        return;
    }

    const deletedMap = getDeletedPagesMap();
    const writes = [];
    const idsToProcess = Array.from(pendingCloudPageIds);
    pendingCloudPageIds.clear();

    idsToProcess.forEach(pid => {
        if (deletedMap[pid]) return;
        const pageData = appState.pages[pid];
        if (!pageData) return;
        if (isBlankPage(pageData) && !pageData.syncedToCloud) return;
        const sig = getPageContentSignature(pageData);
        if (sig === lastCloudSyncedSignature[pid]) return;
        writes.push({ pid, pageData, sig });
    });

    if (writes.length === 0) {
        updateSyncStatusUI(navigator.onLine ? 'synced' : 'offline');
        return;
    }

    isCloudWriteInFlight = true;
    updateSyncStatusUI('syncing');

    const commitPromise = writes.length === 1
        ? db.collection('notes').doc(writes[0].pid).set(pageToCloud(writes[0].pageData), { merge: true })
        : (() => {
            const batch = db.batch();
            writes.forEach(w => batch.set(db.collection('notes').doc(w.pid), pageToCloud(w.pageData), { merge: true }));
            return batch.commit();
        })();

    commitPromise.then(() => {
        let markChanged = false;
        writes.forEach(w => {
            lastCloudSyncedSignature[w.pid] = w.sig;
            if (!w.pageData.syncedToCloud) {
                w.pageData.syncedToCloud = true;
                markChanged = true;
            }
        });
        if (markChanged) {
            localStorage.setItem('schooldb_pages', JSON.stringify(appState.pages));
        }
        isCloudWriteInFlight = false;
        if (cloudWriteReschedule || pendingCloudPageIds.size > 0) {
            cloudWriteReschedule = false;
            flushCloudWriteQueue();
        } else {
            updateSyncStatusUI(navigator.onLine ? 'synced' : 'offline');
        }
    }).catch(err => {
        console.error('Firebase sync error:', err);
        writes.forEach(w => pendingCloudPageIds.add(w.pid));
        isCloudWriteInFlight = false;
        updateSyncStatusUI(navigator.onLine ? 'error' : 'offline');
    });
}

function saveToStorage(immediateCloud = false) {
    // 1. Save locally immediately
    savePagesToStorage();
    
    // Broadcast to other open tabs on same device
    broadcastLocalChange('pages-updated', { activeId: appState.activePageId, user: appState.currentUser });

    // 2. Sync to Firebase (Debounced + Signature Checked)
    if (db) {
        const activeId = appState.activePageId;
        const pageData = activeId ? appState.pages[activeId] : null;
        if (!pageData) {
            if (pendingCloudPageIds.size === 0 && !isCloudWriteInFlight) {
                updateSyncStatusUI(navigator.onLine ? 'synced' : 'offline');
            }
            return;
        }

        // Không đẩy trang trắng mới tạo (Untitled) lên Cloud khi chưa có nội dung
        if (isBlankPage(pageData) && !pageData.syncedToCloud) {
            if (pendingCloudPageIds.size === 0 && !isCloudWriteInFlight) {
                updateSyncStatusUI(navigator.onLine ? 'synced' : 'offline');
            }
            return;
        }

        const sig = getPageContentSignature(pageData);
        if (sig === lastCloudSyncedSignature[activeId] && pendingCloudPageIds.size === 0) {
            if (!isCloudWriteInFlight) {
                updateSyncStatusUI(navigator.onLine ? 'synced' : 'offline');
            }
            return;
        }

        if (sig !== lastCloudSyncedSignature[activeId]) {
            pendingCloudPageIds.add(activeId);
        }

        clearTimeout(firebaseSyncTimeout);
        updateSyncStatusUI(navigator.onLine ? 'syncing' : 'offline');
        if (immediateCloud) {
            flushCloudWriteQueue();
        } else {
            firebaseSyncTimeout = setTimeout(() => {
                flushCloudWriteQueue();
            }, 1500);
        }
    } else {
        updateSyncStatusUI('local-only');
    }
}

function showToast(msg) {
    let container = document.getElementById('toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = 'custom-toast';
    toast.textContent = msg;
    container.appendChild(toast);
    
    setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(10px)';
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}

// --- UI UPDATES ---
function renderSidebar() {
    elements.pageList.innerHTML = '';
    const inboxList = document.getElementById('inbox-list');
    const inboxSection = document.getElementById('inbox-section');
    const inboxCount = document.getElementById('inbox-count');
    if (inboxList) inboxList.innerHTML = '';

    const pages = Object.values(appState.pages);
    const inboxPages = pages
        .filter(p => p.inbox)
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

    const makeItem = (page) => {
        const li = document.createElement('li');
        li.className = `page-item ${page.id === appState.activePageId ? 'active' : ''}`;
        li.innerHTML = `
            <div class="page-item-content">
                <span class="page-icon">${escapeHtml(page.icon || '📄')}</span>
                <span class="page-title">${escapeHtml(page.title || 'Untitled')}</span>
            </div>
            <div class="page-item-actions">
                <button class="page-item-action-btn delete-btn" title="Xóa trang này" type="button">
                    <i class="ri-delete-bin-line"></i>
                </button>
            </div>
        `;
        li.onclick = () => { openPage(page.id); closeMobileSidebar(); };
        const delBtn = li.querySelector('.delete-btn');
        if (delBtn) {
            delBtn.onclick = (e) => {
                e.stopPropagation();
                deletePage(page.id);
            };
        }
        return li;
    };

    pages.filter(p => !p.inbox || !inboxList).forEach(page => elements.pageList.appendChild(makeItem(page)));
    if (inboxList) inboxPages.forEach(page => inboxList.appendChild(makeItem(page)));
    if (inboxSection) inboxSection.style.display = inboxPages.length ? '' : 'none';
    if (inboxCount) inboxCount.textContent = inboxPages.length;
    const navBadge = document.getElementById('mobile-inbox-badge');
    if (navBadge) {
        navBadge.textContent = inboxPages.length;
        navBadge.style.display = inboxPages.length ? '' : 'none';
    }
}

function deletePage(pageId) {
    if (!pageId) return;
    const page = appState.pages[pageId];
    const pageTitle = page ? (page.title || 'Untitled') : 'trang này';
    if (!confirm(`Bạn có chắc chắn muốn xóa trang "${pageTitle}" không?`)) {
        return;
    }
    delete appState.pages[pageId];
    delete lastCloudSyncedSignature[pageId];
    pendingCloudPageIds.delete(pageId);
    markPageDeleted(pageId);
    if (db) {
        db.collection('notes').doc(pageId).delete().catch(err => console.warn('Cloud delete error:', err));
    }
    localStorage.setItem('schooldb_pages', JSON.stringify(appState.pages));
    broadcastLocalChange('pages-updated', { deletedId: pageId });
    renderSidebar();
    showToast(`Đã xóa trang "${pageTitle}"`);
    if (pageId === appState.activePageId) {
        const remainingIds = Object.keys(appState.pages);
        if (remainingIds.length > 0) {
            openPage(remainingIds[0]);
        } else {
            createNewPage();
        }
    }
}

function cleanupBlankPages() {
    flushPendingSave(false);
    const allIds = Object.keys(appState.pages);
    let blankIds = allIds.filter(id => isBlankPage(appState.pages[id]));

    // Nếu tất cả các trang đều trắng, giữ lại 1 trang đang mở (hoặc trang đầu) để không bị màn hình rỗng
    if (blankIds.length > 0 && blankIds.length === allIds.length) {
        const keepId = (appState.activePageId && appState.pages[appState.activePageId]) ? appState.activePageId : allIds[0];
        blankIds = blankIds.filter(id => id !== keepId);
    }

    if (blankIds.length === 0) {
        showToast('✨ Không có trang trắng (Untitled) nào cần dọn!');
        const pop = document.getElementById('more-popover');
        if (pop) pop.style.display = 'none';
        return;
    }

    if (!confirm(`Tìm thấy ${blankIds.length} trang trắng (Untitled) không có nội dung.\nBạn có muốn dọn sạch toàn bộ không?`)) {
        return;
    }

    const activeDeleted = blankIds.includes(appState.activePageId);
    blankIds.forEach(id => {
        delete appState.pages[id];
        delete lastCloudSyncedSignature[id];
        pendingCloudPageIds.delete(id);
    });
    markPageDeleted(blankIds);

    if (db) {
        for (let i = 0; i < blankIds.length; i += 400) {
            const chunk = blankIds.slice(i, i + 400);
            const batch = db.batch();
            chunk.forEach(id => batch.delete(db.collection('notes').doc(id)));
            batch.commit().catch(err => console.warn('Cleanup blank pages cloud error:', err));
        }
    }

    localStorage.setItem('schooldb_pages', JSON.stringify(appState.pages));
    renderSidebar();
    if (activeDeleted) {
        openFirstPageOrCreate();
    }
    const pop = document.getElementById('more-popover');
    if (pop) pop.style.display = 'none';
    showToast(`🧹 Đã dọn sạch ${blankIds.length} trang trắng!`);
}

function toggleSidebarSection(secName) {
    const sec = document.getElementById(`${secName}-section`);
    if (!sec) return;
    sec.classList.toggle('is-collapsed');
    const isCollapsed = sec.classList.contains('is-collapsed');
    localStorage.setItem(`schooldb_section_collapsed_${secName}`, isCollapsed ? '1' : '0');
}

function initSidebarResizer() {
    const resizer = document.getElementById('sidebar-resizer');
    const sidebar = document.getElementById('sidebar');
    if (!resizer || !sidebar) return;

    const savedWidth = localStorage.getItem('schooldb_sidebar_width');
    if (savedWidth) {
        sidebar.style.width = `${savedWidth}px`;
    }

    // Restore section collapse states
    ['inbox', 'private', 'tools'].forEach(secName => {
        if (localStorage.getItem(`schooldb_section_collapsed_${secName}`) === '1') {
            const sec = document.getElementById(`${secName}-section`);
            if (sec) sec.classList.add('is-collapsed');
        }
    });

    let isResizing = false;
    resizer.addEventListener('mousedown', (e) => {
        e.preventDefault();
        isResizing = true;
        resizer.classList.add('is-resizing');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
    });

    document.addEventListener('mousemove', (e) => {
        if (!isResizing) return;
        let newWidth = e.clientX;
        if (newWidth < 200) newWidth = 200;
        if (newWidth > 500) newWidth = 500;
        sidebar.style.width = `${newWidth}px`;
    });

    document.addEventListener('mouseup', () => {
        if (isResizing) {
            isResizing = false;
            resizer.classList.remove('is-resizing');
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            const finalWidth = parseInt(sidebar.style.width, 10);
            if (!isNaN(finalWidth)) {
                localStorage.setItem('schooldb_sidebar_width', finalWidth);
            }
        }
    });
}

function updatePageTitle(title) {
    const pageItem = document.querySelector(`.page-item.active .page-title`);
    if (pageItem) pageItem.textContent = title || 'Untitled';
    const page = appState.pages[appState.activePageId];
    const icon = page ? (page.icon || '📄') : '📄';
    const workspaceName = localStorage.getItem('schooldb_workspace') || 'School NoteBook';
    elements.breadcrumb.innerHTML = `
        <span class="bc-workspace" style="cursor:pointer;" onclick="elements.vocabContainer.style.display='none';elements.editorContainer.style.display='block';"><i class="ri-book-2-line" style="margin-right:4px;"></i>${workspaceName}</span>
        <span style="opacity:0.4; margin:0 6px;">/</span>
        <span class="bc-page" style="color:var(--text-primary); font-weight:500;">
            <span style="margin-right:4px;">${icon}</span>
            <span>${title || 'Untitled'}</span>
        </span>
    `;
}

function applyLockState(locked) {
    const content = document.querySelector('.page-content');
    if (content) content.classList.toggle('is-locked', locked);
    elements.pageTitleInput.readOnly = locked;
    document.querySelectorAll('.block-content').forEach(el => {
        const type = el.getAttribute('data-type');
        if (type !== 'divider' && type !== 'image' && type !== 'toc' && type !== 'math' && type !== 'table' && type !== 'embed') {
            el.contentEditable = !locked;
        }
    });
    document.querySelectorAll('.block-handle').forEach(h => {
        h.style.display = locked ? 'none' : '';
    });
    const addCoverBtn = document.getElementById('add-cover-btn');
    const addIconBtn = document.getElementById('add-icon-btn');
    if (addCoverBtn) addCoverBtn.style.display = locked ? 'none' : '';
    if (addIconBtn) addIconBtn.style.display = locked ? 'none' : '';
}

function openPage(id) {
    if (!appState.pages[id]) return;
    if (appState.activePageId && appState.activePageId !== id) {
        flushPendingSave(false);
    }
    if (typeof hidePasteOptionPill === 'function') {
        hidePasteOptionPill();
    }
    appState.activePageId = id;
    
    // Toggle UI
    elements.editorContainer.style.display = 'block';
    elements.vocabContainer.style.display = 'none';

    const page = appState.pages[id];
    elements.pageTitleInput.value = page.title;
    document.getElementById('page-icon').textContent = page.icon || '📄';
    
    const coverEl = document.getElementById('page-cover');
    if (page.cover) {
        coverEl.style.display = 'block';
        coverEl.querySelector('img').src = page.cover;
    } else {
        coverEl.style.display = 'none';
    }

    // Apply font
    const font = page.font || 'default';
    elements.editorContainer.setAttribute('data-font', font);
    
    // Apply small text
    const isSmall = !!page.smallText;
    document.querySelector('.page-content').classList.toggle('small-text', isSmall);
    
    // Apply full width
    const isFull = !!page.fullWidth;
    document.querySelector('.page-content').classList.toggle('full-width', isFull);

    updatePageTitle(page.title);

    // Inbox banner (ghi chú từ Mini Note / CLI / chia sẻ)
    const banner = document.getElementById('inbox-banner');
    if (banner) {
        banner.style.display = page.inbox ? 'flex' : 'none';
        const srcLabel = { mini: 'S-Pad', cli: 'CLI', share: 'chia sẻ' }[page.source] || 'ghi nhanh';
        const label = banner.querySelector('.inbox-banner-text');
        if (label) {
            const tags = (page.tags || []).map(t => `<span class="inbox-tag">#${escapeHtml(t)}</span>`).join(' ');
            label.innerHTML = `📥 Ghi chú từ <b>${srcLabel}</b> đang nằm trong Inbox ${tags}`;
        }
    }
    
    renderBlocks(page.blocks);
    EditorHistory.init();
    
    // Apply lock state
    applyLockState(!!page.locked);
    
    renderSidebar(); // Update active state
}

// --- PAGE HEADER ACTIONS (ICON & COVER) ---
const curatedCovers = [
    // Tech & Coding
    {
        cat: 'tech',
        title: 'Cyber Code Matrix',
        url: 'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?w=1200&q=80'
    },
    {
        cat: 'tech',
        title: 'Minimalist Workspace',
        url: 'https://images.unsplash.com/photo-1517694712202-14dd9538aa97?w=1200&q=80'
    },
    {
        cat: 'tech',
        title: 'Cyber Security Grid',
        url: 'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=1200&q=80'
    },
    {
        cat: 'tech',
        title: 'Processor Chipset',
        url: 'https://images.unsplash.com/photo-1518770660439-4636190af475?w=1200&q=80'
    },
    {
        cat: 'tech',
        title: 'Developer Keyboard',
        url: 'https://images.unsplash.com/photo-1587829741301-dc798b83add3?w=1200&q=80'
    },

    // Study & Learning
    {
        cat: 'study',
        title: 'Classic Library',
        url: 'https://images.unsplash.com/photo-1524995997946-a1c2e315a42f?w=1200&q=80'
    },
    {
        cat: 'study',
        title: 'Study Desk & Coffee',
        url: 'https://images.unsplash.com/photo-1497633762265-9d179a990aa6?w=1200&q=80'
    },
    {
        cat: 'study',
        title: 'Stationery & Notes',
        url: 'https://images.unsplash.com/photo-1456513080510-7bf3a84b82f8?w=1200&q=80'
    },
    {
        cat: 'study',
        title: 'Campus Architecture',
        url: 'https://images.unsplash.com/photo-1541339907198-e08756dedf3f?w=1200&q=80'
    },
    {
        cat: 'study',
        title: 'Open Journal Notebook',
        url: 'https://images.unsplash.com/photo-1512820790803-83ca734da794?w=1200&q=80'
    },

    // Nature & Calm
    {
        cat: 'nature',
        title: 'Misty Pine Forest',
        url: 'https://images.unsplash.com/photo-1511497584788-87676104235f?w=1200&q=80'
    },
    {
        cat: 'nature',
        title: 'Sunset Ocean Horizon',
        url: 'https://images.unsplash.com/photo-1507525428034-b723cf961d3e?w=1200&q=80'
    },
    {
        cat: 'nature',
        title: 'Emerald Green Forest',
        url: 'https://images.unsplash.com/photo-1448375240586-882707db888b?w=1200&q=80'
    },
    {
        cat: 'nature',
        title: 'Milky Way & Starry Night',
        url: 'https://images.unsplash.com/photo-1506744038136-46273834b3fb?w=1200&q=80'
    },
    {
        cat: 'nature',
        title: 'Spring Sakura Blossom',
        url: 'https://images.unsplash.com/photo-1522383225653-ed111181a951?w=1200&q=80'
    },

    // Modern Gradient & Abstract
    {
        cat: 'gradient',
        title: 'Holographic Pastel',
        url: 'https://images.unsplash.com/photo-1579546929518-9e396f3cc809?w=1200&q=80'
    },
    {
        cat: 'gradient',
        title: 'Deep Purple Aurora',
        url: 'https://images.unsplash.com/photo-1557682250-33bd709cbe85?w=1200&q=80'
    },
    {
        cat: 'gradient',
        title: 'Sunset Coral Mesh',
        url: 'https://images.unsplash.com/photo-1557683316-973673baf926?w=1200&q=80'
    },
    {
        cat: 'gradient',
        title: 'Neon Fluid 3D Wave',
        url: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=1200&q=80'
    },
    {
        cat: 'gradient',
        title: 'Warm Peach Glow',
        url: 'https://images.unsplash.com/photo-1508739773434-c26b3d09e071?w=1200&q=80'
    }
];

const emojiData = [
    // Study & Learning (Học tập)
    { emoji: '📚', cat: 'study', kw: 'sach book doc read study giao trinh' },
    { emoji: '📖', cat: 'study', kw: 'sach mo open book study doc' },
    { emoji: '✏️', cat: 'study', kw: 'but chi pencil write viet ghi chep' },
    { emoji: '📝', cat: 'study', kw: 'ghi chu note memo paper bai tap' },
    { emoji: '🎓', cat: 'study', kw: 'tot nghiep graduate university cap hoc dai hoc' },
    { emoji: '🔬', cat: 'study', kw: 'kinh hien vi microscope science khoa hoc lab' },
    { emoji: '🧪', cat: 'study', kw: 'ong nghiem test tube chemistry hoa hoc thi nghiem' },
    { emoji: '📐', cat: 'study', kw: 'thuoc ke ruler math toan hinh hoc' },
    { emoji: '🔭', cat: 'study', kw: 'kinh thien van telescope astronomy vu tru sao' },
    { emoji: '💡', cat: 'study', kw: 'bong den idea sang tao light bulb y tuong' },
    { emoji: '🧠', cat: 'study', kw: 'nao bo brain tu duy mind think tri tue' },
    { emoji: '📊', cat: 'study', kw: 'bieu do chart analytics data thong ke cot' },
    { emoji: '📈', cat: 'study', kw: 'tang truong chart growth trend up phat trien' },
    { emoji: '📌', cat: 'study', kw: 'dinh ghim pin ghim attach quan trong' },
    { emoji: '📋', cat: 'study', kw: 'clipboard bang ghi chep ke hoach plan danh sach' },
    { emoji: '🔖', cat: 'study', kw: 'bookmark the danh dau doc sach luu lai' },

    // Tech & Coding (Công nghệ)
    { emoji: '💻', cat: 'tech', kw: 'may tinh laptop computer code lap trinh dev' },
    { emoji: '🖥️', cat: 'tech', kw: 'man hinh monitor desktop pc display may tinh ban' },
    { emoji: '⌨️', cat: 'tech', kw: 'ban phim keyboard go phim typing go' },
    { emoji: '🖱️', cat: 'tech', kw: 'chuot mouse click chuot may tinh' },
    { emoji: '📱', cat: 'tech', kw: 'dien thoai phone mobile smartphone app' },
    { emoji: '⚙️', cat: 'tech', kw: 'cai dat gear setting config tool thiet lap' },
    { emoji: '🔧', cat: 'tech', kw: 'co le wrench tool fix sua chua debug' },
    { emoji: '🔨', cat: 'tech', kw: 'bua hammer build xay dung cong cu' },
    { emoji: '🚀', cat: 'tech', kw: 'ten lua rocket launch deploy khoi nghiep toc do' },
    { emoji: '🤖', cat: 'tech', kw: 'robot ai bot automation tri tue nhan tao tu dong' },
    { emoji: '🌐', cat: 'tech', kw: 'web internet network mang toan cau website' },
    { emoji: '🔒', cat: 'tech', kw: 'khoa lock security bao mat password mat khau' },
    { emoji: '📡', cat: 'tech', kw: 've tinh satellite antenna tin hieu signal song' },
    { emoji: '🔋', cat: 'tech', kw: 'pin battery power nang luong nap pin' },
    { emoji: '💾', cat: 'tech', kw: 'dia mem floppy disk save luu tru storage disk' },
    { emoji: '⚡', cat: 'tech', kw: 'tia chop lightning fast speed nhanh hieu qua' },

    // Emotion & Vibe (Cảm xúc & Tương tác)
    { emoji: '😀', cat: 'emotion', kw: 'vui cuoi happy smile face mat cuoi' },
    { emoji: '😎', cat: 'emotion', kw: 'ngau cool sunglasses pro kinh ram xin' },
    { emoji: '🤔', cat: 'emotion', kw: 'suy nghi think wonder question thac mac' },
    { emoji: '🥳', cat: 'emotion', kw: 'an mung party celebrate happy tiec party hat' },
    { emoji: '🤩', cat: 'emotion', kw: 'ngoi sao mat star struck wow amazed phan khich' },
    { emoji: '✨', cat: 'emotion', kw: 'lap lanh sparkle star magic toa sang lung linh' },
    { emoji: '🔥', cat: 'emotion', kw: 'lua fire hot trending chay nhiet huyet xuan hoa' },
    { emoji: '⭐', cat: 'emotion', kw: 'ngoi sao star favorite danh gia uu tien' },
    { emoji: '💯', cat: 'emotion', kw: 'tram diem 100 perfect diem muoi xuat sac' },
    { emoji: '🎯', cat: 'emotion', kw: 'muc tieu target goal focus chinh xac dung dich' },
    { emoji: '💖', cat: 'emotion', kw: 'trai tim heart love yeu thich quan tam' },
    { emoji: '👏', cat: 'emotion', kw: 'vo tay clap cheer hoan ho khen ngoi' },
    { emoji: '🙌', cat: 'emotion', kw: 'hai tay celebrating praise hoan ho yeah' },
    { emoji: '✌️', cat: 'emotion', kw: 'peace hoa binh victory chien thang hai ngon tay' },
    { emoji: '🎉', cat: 'emotion', kw: 'phao hoa tada party celebration chuc mung' },
    { emoji: '☕', cat: 'emotion', kw: 'ca phe coffee chill relax nghi ngoi sang' },

    // Life & Nature (Đời sống & Thiên nhiên)
    { emoji: '🌿', cat: 'life', kw: 'la cay herb leaf nature cay coi moi truong xanh' },
    { emoji: '🌸', cat: 'life', kw: 'hoa anh dao sakura flower hoa blossom mua xuan' },
    { emoji: '🍀', cat: 'life', kw: 'co bon la clover lucky may man co xanh' },
    { emoji: '🌞', cat: 'life', kw: 'mat troi sun morning sang am ap nang' },
    { emoji: '🌙', cat: 'life', kw: 'mat trang moon night dem toi trua dem' },
    { emoji: '🌈', cat: 'life', kw: 'cau vong rainbow hy vong mau sac troi mua' },
    { emoji: '🐱', cat: 'life', kw: 'meo cat pet thu cung de thuong dong vat' },
    { emoji: '🍕', cat: 'life', kw: 'pizza food thuc an do an an trua' },
    { emoji: '🍔', cat: 'life', kw: 'burger hamburger fast food banh mi' },
    { emoji: '⚽', cat: 'life', kw: 'bong da soccer football sport the thao banh' },
    { emoji: '🎮', cat: 'life', kw: 'tay cam tro choi game gaming play giai tri' },
    { emoji: '🎧', cat: 'life', kw: 'tai nghe headphone music am nhac nghe nhac' },
    { emoji: '🚲', cat: 'life', kw: 'xe dap bike bicycle ride di chuyen the duc' },
    { emoji: '✈️', cat: 'life', kw: 'may bay airplane fly travel du lich chuyen di' },
    { emoji: '🏕️', cat: 'life', kw: 'cam trai camping camp nature da ngoai rung leu' },
    { emoji: '🎨', cat: 'life', kw: 'bang mau art paint ve hoi hoa sang tao mau' },

    // Office & Organization (Quản lý)
    { emoji: '📂', cat: 'office', kw: 'thu muc open folder file doc tai lieu mo' },
    { emoji: '📁', cat: 'office', kw: 'thu muc folder file luu tru ho so' },
    { emoji: '📄', cat: 'office', kw: 'trang giay page document van ban giay to' },
    { emoji: '🗓️', cat: 'office', kw: 'lich calendar schedule lich trinh thoi gian bieu' },
    { emoji: '📅', cat: 'office', kw: 'ngay thang calendar date event su kien' },
    { emoji: '⏰', cat: 'office', kw: 'dong ho bao thuc clock alarm time thoi gian gio' },
    { emoji: '⏳', cat: 'office', kw: 'dong ho cat hourglass wait cho deadline sap het gio' },
    { emoji: '🏷️', cat: 'office', kw: 'the tag label phan loai nhan mac' },
    { emoji: '💼', cat: 'office', kw: 'cap tai lieu briefcase work cong viec di lam' },
    { emoji: '🗂️', cat: 'office', kw: 'phan chia tab dividers sort phan muc' },
    { emoji: '🗃️', cat: 'office', kw: 'hop ho so file box archive luu tru ho so' },
    { emoji: '📉', cat: 'office', kw: 'giam sut chart decline trend down ha nhiet' },
    { emoji: '✉️', cat: 'office', kw: 'thu email envelope mail tin nhan thu tu' },
    { emoji: '📦', cat: 'office', kw: 'hop package delivery kien hang box giao hang' },
    { emoji: '🔔', cat: 'office', kw: 'chuong thong bao bell notification nhac nho' },
    { emoji: '🔑', cat: 'office', kw: 'chia khoa key access mat ma khoa mo' }
];

let currentEmojiCategory = 'all';
let currentCoverCategory = 'all';

function renderEmojiGrid(category = 'all', query = '') {
    const grid = document.getElementById('emoji-grid');
    if (!grid) return;
    grid.innerHTML = '';
    
    const q = (query || '').toLowerCase().trim();
    const filtered = emojiData.filter(item => {
        const matchesCategory = (category === 'all' || item.cat === category);
        const matchesQuery = !q || item.emoji.includes(q) || item.kw.toLowerCase().includes(q);
        return matchesCategory && matchesQuery;
    });

    if (filtered.length === 0) {
        grid.innerHTML = '<div style="grid-column: 1 / -1; padding: 24px; text-align: center; color: var(--text-placeholder); font-size: 13px;">Không tìm thấy icon nào phù hợp với từ khóa</div>';
        return;
    }

    filtered.forEach(item => {
        const span = document.createElement('span');
        span.className = 'emoji-item';
        span.textContent = item.emoji;
        span.title = item.kw.split(' ')[0] || '';
        span.onclick = () => {
            applyIcon(item.emoji);
            document.getElementById('emoji-picker').style.display = 'none';
        };
        grid.appendChild(span);
    });
}

function selectEmojiCategory(cat, btn) {
    currentEmojiCategory = cat;
    document.querySelectorAll('.emoji-tab-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    
    const searchVal = document.getElementById('emoji-search-input')?.value || '';
    renderEmojiGrid(cat, searchVal);
}

function filterEmojis(val) {
    renderEmojiGrid(currentEmojiCategory, val);
}

function applyCustomEmoji() {
    const input = document.getElementById('custom-emoji-input');
    const val = input ? input.value.trim() : '';
    if (!val) {
        showToast('⚠️ Hãy nhập ký tự hoặc emoji!');
        return;
    }
    applyIcon(val);
    input.value = '';
    document.getElementById('emoji-picker').style.display = 'none';
    showToast('✨ Đã cập nhật icon trang!');
}

function removeIcon() {
    const page = appState.pages[appState.activePageId];
    if (page) {
        page.icon = '📄';
        document.getElementById('page-icon').textContent = '📄';
        triggerSave();
        renderSidebar();
        document.getElementById('emoji-picker').style.display = 'none';
        showToast('🗑️ Đã đặt lại biểu tượng mặc định');
    }
}

function renderCoverGrid(category = 'all') {
    const grid = document.getElementById('cover-grid');
    if (!grid) return;
    grid.innerHTML = '';
    
    const filtered = (category === 'all') 
        ? curatedCovers 
        : curatedCovers.filter(c => c.cat === category);

    filtered.forEach(item => {
        const div = document.createElement('div');
        div.className = 'cover-item';
        div.style.backgroundImage = `url(${item.url})`;
        div.title = item.title;
        div.onclick = () => {
            applyCover(item.url);
            document.getElementById('cover-picker').style.display = 'none';
            showToast(`🖼️ Đã đổi ảnh bìa: ${item.title}`);
        };
        grid.appendChild(div);
    });
}

function filterCoverGallery(cat, btn) {
    currentCoverCategory = cat;
    document.querySelectorAll('.cover-filter-btn').forEach(b => b.classList.remove('active'));
    if (btn) btn.classList.add('active');
    renderCoverGrid(cat);
}

function switchCoverTab(tabName) {
    const tabGallery = document.getElementById('cover-tab-gallery');
    const tabUpload = document.getElementById('cover-tab-upload');
    const tabLink = document.getElementById('cover-tab-link');
    
    const btnGallery = document.getElementById('tab-cover-gallery-btn');
    const btnUpload = document.getElementById('tab-cover-upload-btn');
    const btnLink = document.getElementById('tab-cover-link-btn');

    if (tabGallery) tabGallery.style.display = (tabName === 'gallery') ? 'block' : 'none';
    if (tabUpload) tabUpload.style.display = (tabName === 'upload') ? 'block' : 'none';
    if (tabLink) tabLink.style.display = (tabName === 'link') ? 'block' : 'none';

    if (btnGallery) btnGallery.classList.toggle('active', tabName === 'gallery');
    if (btnUpload) btnUpload.classList.toggle('active', tabName === 'upload');
    if (btnLink) btnLink.classList.toggle('active', tabName === 'link');
}

function handleCoverFileUpload(event) {
    const file = event.target.files && event.target.files[0];
    if (file) {
        processCoverFile(file);
    }
    event.target.value = '';
}

function processCoverFile(file) {
    if (!file.type.startsWith('image/')) {
        showToast('⚠️ Vui lòng chọn tệp hình ảnh hợp lệ (PNG, JPG, WebP)!');
        return;
    }

    showToast('⏳ Đang tối ưu hóa dung lượng ảnh...');
    
    const reader = new FileReader();
    reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
            try {
                // Downscale & compress with canvas to keep localStorage safe
                const canvas = document.createElement('canvas');
                let width = img.width;
                let height = img.height;
                const maxW = 1400;
                const maxH = 600;

                if (width > maxW || height > maxH) {
                    const ratio = Math.min(maxW / width, maxH / height);
                    width = Math.round(width * ratio);
                    height = Math.round(height * ratio);
                }

                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, width, height);

                const compressedDataUrl = canvas.toDataURL('image/jpeg', 0.82);
                applyCover(compressedDataUrl);
                document.getElementById('cover-picker').style.display = 'none';
                showToast('🖼️ Đã tải và áp dụng ảnh bìa từ máy tính!');
            } catch (err) {
                console.error('Lỗi nén ảnh:', err);
                if (e.target.result.length < 2 * 1024 * 1024) {
                    applyCover(e.target.result);
                    document.getElementById('cover-picker').style.display = 'none';
                    showToast('🖼️ Đã áp dụng ảnh bìa từ máy tính!');
                } else {
                    showToast('⚠️ Ảnh quá lớn, vui lòng chọn ảnh có kích thước nhẹ hơn!');
                }
            }
        };
        img.onerror = () => {
            showToast('⚠️ Không thể tải dữ liệu ảnh!');
        };
        img.src = e.target.result;
    };
    reader.onerror = () => {
        showToast('⚠️ Đọc tệp thất bại!');
    };
    reader.readAsDataURL(file);
}

function setupCoverDropzone() {
    const dropzone = document.querySelector('.cover-upload-dropzone');
    if (!dropzone) return;

    ['dragenter', 'dragover'].forEach(eventName => {
        dropzone.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.add('dragover');
        }, false);
    });

    ['dragleave', 'drop'].forEach(eventName => {
        dropzone.addEventListener(eventName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.remove('dragover');
        }, false);
    });

    dropzone.addEventListener('drop', (e) => {
        const dt = e.dataTransfer;
        const files = dt.files;
        if (files && files.length > 0) {
            processCoverFile(files[0]);
        }
    }, false);
}

function applyCustomLinkCover() {
    const input = document.getElementById('custom-cover-input');
    const val = input ? input.value.trim() : '';
    if (!val) {
        showToast('⚠️ Vui lòng nhập link ảnh hợp lệ!');
        return;
    }
    applyCover(val);
    document.getElementById('cover-picker').style.display = 'none';
    showToast('🌐 Đã áp dụng ảnh bìa từ link bên ngoài!');
}

function removeCover() {
    const page = appState.pages[appState.activePageId];
    if (page) {
        page.cover = null;
        const coverEl = document.getElementById('page-cover');
        if (coverEl) {
            coverEl.style.display = 'none';
            const img = coverEl.querySelector('img');
            if (img) img.src = '';
        }
        triggerSave();
        document.getElementById('cover-picker').style.display = 'none';
        showToast('🗑️ Đã xóa ảnh bìa khỏi trang');
    }
}

function initPopovers() {
    // Populate emoji grid and cover gallery
    renderEmojiGrid('all');
    renderCoverGrid('all');
    setupCoverDropzone();

    // Link URL input handling
    const customBtn = document.getElementById('custom-cover-btn');
    if (customBtn) {
        customBtn.onclick = applyCustomLinkCover;
    }

    const customInput = document.getElementById('custom-cover-input');
    const previewContainer = document.getElementById('cover-link-preview');
    const previewImg = document.getElementById('cover-preview-img');
    if (customInput && previewContainer && previewImg) {
        customInput.addEventListener('input', () => {
            const url = customInput.value.trim();
            if (url && (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:image/'))) {
                previewImg.src = url;
                previewContainer.style.display = 'block';
            } else {
                previewContainer.style.display = 'none';
            }
        });
        customInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                applyCustomLinkCover();
            }
        });
    }

    const customEmojiInput = document.getElementById('custom-emoji-input');
    if (customEmojiInput) {
        customEmojiInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                applyCustomEmoji();
            }
        });
    }
}

function applyIcon(iconStr) {
    const page = appState.pages[appState.activePageId];
    if (page) {
        page.icon = iconStr;
        document.getElementById('page-icon').textContent = iconStr;
        triggerSave();
        renderSidebar();
    }
}

function applyCover(coverUrl) {
    const page = appState.pages[appState.activePageId];
    if (page) {
        page.cover = coverUrl;
        const coverEl = document.getElementById('page-cover');
        coverEl.style.display = 'block';
        coverEl.querySelector('img').src = page.cover;
        triggerSave();
    }
}

function addCover(e) {
    showCoverPicker(e.target);
}

function changeCover(e) {
    showCoverPicker(e.target);
}

function changeIcon(e) {
    showEmojiPicker(e.target);
}

function showEmojiPicker(target) {
    const picker = document.getElementById('emoji-picker');
    const rect = target.getBoundingClientRect();
    picker.style.display = 'block';
    
    // Position below target, keeping inside viewport
    const top = rect.bottom + window.scrollY + 6;
    let left = rect.left + window.scrollX;
    if (left + 390 > window.innerWidth) {
        left = window.innerWidth - 400;
    }
    if (left < 10) left = 10;
    
    picker.style.top = `${top}px`;
    picker.style.left = `${left}px`;
    picker.style.right = 'auto';

    // Auto-focus search input
    const searchInput = document.getElementById('emoji-search-input');
    if (searchInput) {
        searchInput.value = '';
        setTimeout(() => searchInput.focus(), 60);
        filterEmojis('');
    }
}

function showCoverPicker(target) {
    const picker = document.getElementById('cover-picker');
    const rect = target.getBoundingClientRect();
    picker.style.display = 'block';
    
    const top = rect.bottom + window.scrollY + 6;
    picker.style.top = `${top}px`;
    picker.style.right = '32px';
    picker.style.left = 'auto';

    switchCoverTab('gallery');
}

// Global window bindings for HTML inline onclick handlers
window.renderEmojiGrid = renderEmojiGrid;
window.selectEmojiCategory = selectEmojiCategory;
window.filterEmojis = filterEmojis;
window.applyCustomEmoji = applyCustomEmoji;
window.removeIcon = removeIcon;
window.renderCoverGrid = renderCoverGrid;
window.filterCoverGallery = filterCoverGallery;
window.switchCoverTab = switchCoverTab;
window.handleCoverFileUpload = handleCoverFileUpload;
window.applyCustomLinkCover = applyCustomLinkCover;
window.removeCover = removeCover;
window.addCover = addCover;
window.changeCover = changeCover;
window.changeIcon = changeIcon;
window.showEmojiPicker = showEmojiPicker;
window.showCoverPicker = showCoverPicker;

const app = {
    createNewPage,
    manualSync: () => syncAllToCloud(false),
    installPwa: () => (typeof triggerPwaInstall === 'function' ? triggerPwaInstall() : null),
    showVocab: () => {
        elements.editorContainer.style.display = 'none';
        elements.vocabContainer.style.display = 'block';
        document.querySelectorAll('.page-item').forEach(el => el.classList.remove('active'));
        const workspaceName = localStorage.getItem('schooldb_workspace') || 'School NoteBook';
        elements.breadcrumb.innerHTML = `
            <span class="bc-workspace" style="cursor:pointer;" onclick="elements.vocabContainer.style.display='none';elements.editorContainer.style.display='block';"><i class="ri-book-2-line" style="margin-right:4px;"></i>${workspaceName}</span>
            <span style="opacity:0.4; margin:0 6px;">/</span>
            <span class="bc-page" style="color:var(--text-primary); font-weight:600;">
                <span style="margin-right:4px;">📚</span>
                <span>Kho từ vựng & Flashcard</span>
            </span>
        `;
        vocab.initVocab();
    },
    setPageFont: (fontName) => {
        const page = appState.pages[appState.activePageId];
        if (!page) return;
        page.font = fontName;
        elements.editorContainer.setAttribute('data-font', fontName);
        document.querySelectorAll('.font-btn').forEach(btn => {
            btn.classList.toggle('active', btn.getAttribute('data-font') === fontName);
        });
        triggerSave();
    },
    toggleSmallText: (enabled) => {
        const page = appState.pages[appState.activePageId];
        if (!page) return;
        page.smallText = enabled;
        document.querySelector('.page-content').classList.toggle('small-text', enabled);
        triggerSave();
    },
    toggleFullWidth: (enabled) => {
        const page = appState.pages[appState.activePageId];
        if (!page) return;
        page.fullWidth = enabled;
        document.querySelector('.page-content').classList.toggle('full-width', enabled);
        triggerSave();
    },
    toggleLockPage: (enabled) => {
        const page = appState.pages[appState.activePageId];
        if (!page) return;
        page.locked = enabled;
        applyLockState(enabled);
        showToast(enabled ? '🔒 Đã khóa trang (chỉ đọc)' : '🔓 Đã mở khóa trang');
        triggerSave();
    },
    duplicateCurrentPage: () => {
        const curPage = appState.pages[appState.activePageId];
        if (!curPage) return;
        const newId = generateId();
        const curBlocks = serializeBlocks();
        const clonedBlocks = JSON.parse(JSON.stringify(curBlocks)).map(b => ({
            ...b,
            id: generateId()
        }));
        appState.pages[newId] = {
            ...JSON.parse(JSON.stringify(curPage)),
            id: newId,
            title: (curPage.title || 'Untitled') + ' (Copy)',
            blocks: clonedBlocks,
            syncedToCloud: false
        };
        saveToStorage();
        renderSidebar();
        openPage(newId);
        showToast('Đã nhân bản trang!');
        const pop = document.getElementById('more-popover');
        if (pop) pop.style.display = 'none';
    },
    copyPageLink: () => {
        const link = window.location.origin + window.location.pathname + '#' + appState.activePageId;
        navigator.clipboard.writeText(link).then(() => {
            showToast('Đã copy link trang!');
        });
        const pop = document.getElementById('more-popover');
        if (pop) pop.style.display = 'none';
    },
    copyPageContents: () => {
        flushPendingSave(false);
        const page = appState.pages[appState.activePageId];
        if (!page) return;
        let text = `# ${page.title || 'Untitled'}\n\n`;
        page.blocks.forEach(b => {
            const indentStr = '  '.repeat(b.indent || 0);
            if (b.type === 'code') {
                const rawCode = decodeHtmlEntities(b.content || '');
                const lang = (b.codeLang && b.codeLang !== 'auto' && b.codeLang !== 'text') ? b.codeLang : '';
                text += `${indentStr}\`\`\`${lang}\n${rawCode}\n${indentStr}\`\`\`\n`;
            } else {
                text += `${indentStr}${b.content}\n`;
            }
        });
        navigator.clipboard.writeText(text).then(() => {
            showToast('Đã copy toàn bộ nội dung trang!');
        });
        const pop = document.getElementById('more-popover');
        if (pop) pop.style.display = 'none';
    },
    showWordCount: () => {
        const page = appState.pages[appState.activePageId];
        if (!page) return;
        let text = page.blocks.map(b => b.content).join(' ');
        const words = text.trim().split(/\s+/).filter(w => w.length > 0).length;
        const chars = text.length;
        alert(`Thống kê trang:\n- Số từ: ${words}\n- Số ký tự: ${chars}\n- Thời gian đọc ước tính: ~${Math.ceil(words / 200)} phút`);
        document.getElementById('more-popover').style.display = 'none';
    },
    exportToTxt: () => {
        flushPendingSave(false);
        const page = appState.pages[appState.activePageId];
        if (!page) return;
        let text = `# ${page.title || 'Untitled'}\n\n`;
        page.blocks.forEach(b => {
            if (b.type === 'code') {
                const rawCode = decodeHtmlEntities(b.content || '');
                const lang = (b.codeLang && b.codeLang !== 'auto' && b.codeLang !== 'text') ? b.codeLang : '';
                text += `\n\`\`\`${lang}\n${rawCode}\n\`\`\`\n\n`;
                return;
            }
            if (b.type === 'table') {
                try {
                    const parsed = JSON.parse(b.content);
                    if (parsed && Array.isArray(parsed.rows) && parsed.rows.length > 0) {
                        const numCols = parsed.rows[0].length;
                        text += '\n| ' + parsed.rows[0].map(c => String(c).replace(/<[^>]*>/g, '').trim()).join(' | ') + ' |\n';
                        text += '| ' + new Array(numCols).fill('---').join(' | ') + ' |\n';
                        for (let i = 1; i < parsed.rows.length; i++) {
                            text += '| ' + parsed.rows[i].map(c => String(c).replace(/<[^>]*>/g, '').trim()).join(' | ') + ' |\n';
                        }
                        text += '\n';
                        return;
                    }
                } catch (e) {}
            }
            text += b.content + '\n';
        });
        
        const blob = new Blob([text], { type: 'text/plain' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${page.title || 'Export'}.txt`;
        a.click();
        document.getElementById('more-popover').style.display = 'none';
    },
    deleteCurrentPage: () => {
        deletePage(appState.activePageId);
        const pop = document.getElementById('more-popover');
        if (pop) pop.style.display = 'none';
    },
    cleanupBlankPages: () => cleanupBlankPages(),
    deletePage: (id) => deletePage(id),
    toggleSidebarSection: (sec) => toggleSidebarSection(sec),
    shareWeb: () => {
        const page = appState.pages[appState.activePageId];
        if (!page) return;
        const title = page.title || 'Untitled';
        const text = page.blocks ? page.blocks.map(b => b.content).join('\n') : '';
        if (navigator.share) {
            navigator.share({
                title: title,
                text: text,
                url: window.location.href
            }).catch(() => {});
        } else {
            app.copyPageContents();
        }
        const pop = document.getElementById('share-popover');
        if (pop) pop.style.display = 'none';
    },
    // Chuyển ghi chú từ Inbox vào sổ tay chính
    moveToNotebook: () => {
        const page = appState.pages[appState.activePageId];
        if (!page) return;
        page.inbox = false;
        if (!page.icon || page.icon === '⚡') page.icon = '📄';
        saveToStorage();
        renderSidebar();
        openPage(page.id);
        showToast('✅ Đã chuyển vào sổ tay');
    },
    getVocabMobileUrl: () => {
        const u = appState ? (appState.currentUser || 'school') : 'school';
        if (location.protocol === 'file:') {
            return u === 'water' ? 'water/vocab/index.html' : 'vocab.html';
        }
        return u === 'water' ? '/water/vocab' : '/school/vocab';
    },
    openMiniNote: () => {
        const u = appState ? (appState.currentUser || 'school') : 'school';
        const isLocal = location.protocol === 'file:' || location.port !== '';
        const targetUrl = isLocal ? `mini.html?user=${u}` : `/${u}/mini`;
        const isStandalone = window.matchMedia('(display-mode: standalone)').matches;
        if (isStandalone || window.innerWidth < 768) {
            window.location.href = targetUrl;
        } else {
            window.open(targetUrl, `mininote_${u}`, 'width=460,height=720');
        }
    },
    openSidebar: () => openMobileSidebar(),
    showPages: () => {
        elements.vocabContainer.style.display = 'none';
        elements.editorContainer.style.display = 'block';
        openMobileSidebar();
    }
};

// --- CUSTOM BLOCK EDITOR LOGIC ---
let activeBlockElement = null;
let activeBlockId = null;

function renderBlocks(blocks) {
    elements.blockEditor.innerHTML = '';
    if (!blocks || blocks.length === 0) {
        blocks = [{ id: generateId(), type: 'text', content: '', indent: 0 }];
    }
    blocks.forEach(block => {
        const blockEl = createBlockElement(
            block.type, 
            block.content, 
            block.id, 
            block.indent || 0,
            block.color || null,
            block.bgColor || null,
            block.collapsed || false,
            block
        );
        elements.blockEditor.appendChild(blockEl);
    });

    // Cập nhật trạng thái ẩn/hiện ban đầu cho các khối con của Toggle đang đóng
    let hideIndentThreshold = null;
    const allWrappers = Array.from(elements.blockEditor.querySelectorAll('.block-wrapper'));
    allWrappers.forEach(w => {
        const myIndent = parseInt(w.getAttribute('data-indent') || '0', 10);
        if (hideIndentThreshold !== null) {
            if (myIndent > hideIndentThreshold) {
                w.style.display = 'none';
            } else {
                hideIndentThreshold = null;
            }
        }
        const isCollapsed = w.getAttribute('data-collapsed') === 'true';
        const wType = w.getAttribute('data-type') || '';
        if (isCollapsed && (wType === 'toggle' || wType.startsWith('toggle-'))) {
            const icon = w.querySelector('.toggle-icon');
            if (icon) icon.classList.remove('open');
            if (hideIndentThreshold === null) {
                hideIndentThreshold = myIndent;
            }
        }
    });

    initSortable();
}

let sortableInstance = null;
function initSortable() {
    if (typeof Sortable !== 'undefined' && elements.blockEditor) {
        if (sortableInstance) {
            sortableInstance.destroy();
        }
        sortableInstance = new Sortable(elements.blockEditor, {
            handle: '.block-handle',
            animation: 180,
            ghostClass: 'sortable-ghost',
            chosenClass: 'sortable-chosen',
            dragClass: 'sortable-drag',
            fallbackClass: 'sortable-fallback',
            forceFallback: true,        // Critical: fixes HTML5 drag coordinate jump on Windows Chrome/Edge
            fallbackOnBody: false,      // Critical: keeps clone in editor container
            fallbackTolerance: 3,
            swapThreshold: 0.65,
            invertSwap: true,
            delay: 220,                 // Mobile: long-press to drag so normal scrolling isn't hijacked
            delayOnTouchOnly: true,
            touchStartThreshold: 4,
            scroll: document.getElementById('editor-container'),
            scrollSensitivity: 70,
            scrollSpeed: 14,
            bubbleScroll: true,
            onStart: () => {
                document.body.classList.add('is-dragging');
            },
            onEnd: () => {
                document.body.classList.remove('is-dragging');
                triggerSave();
            }
        });
    }
}

function serializeBlocks() {
    const blocks = [];
    elements.blockEditor.querySelectorAll('.block-wrapper').forEach(wrapper => {
        const contentEl = wrapper.querySelector('.block-content');
        if (!contentEl) return;
        const type = contentEl.getAttribute('data-type');
        
        // Lưu trữ khối hình ảnh với đầy đủ metadata (src, caption, width, align, frameStyle)
        if (type === 'image') {
            const img = contentEl.querySelector('img.note-image') || contentEl.querySelector('img');
            const cap = contentEl.querySelector('.image-caption');
            const mediaWrap = contentEl.querySelector('.image-media-wrapper');
            let src = img ? (img.getAttribute('src') || '') : '';
            if (!src && contentEl.dataset.src) src = contentEl.dataset.src;
            const caption = cap ? (cap.innerText || cap.textContent || '').trim() : '';
            const width = (mediaWrap && mediaWrap.style.width) ? mediaWrap.style.width : (img && img.style.width ? img.style.width : 'fit-content');
            const align = contentEl.getAttribute('data-align') || 'center';
            const frameStyle = mediaWrap ? (mediaWrap.getAttribute('data-frame') || 'standard') : 'standard';
            
            blocks.push({
                id: wrapper.getAttribute('data-id'),
                type: 'image',
                content: JSON.stringify({ src, caption, width, align, frameStyle }),
                indent: parseInt(wrapper.getAttribute('data-indent') || '0', 10)
            });
            return;
        }

        // Lưu trữ khối công thức toán học (Math / LaTeX)
        if (type === 'math') {
            const latex = contentEl.dataset.latex || '';
            let meta = {};
            try {
                meta = contentEl.dataset.mathMeta ? JSON.parse(contentEl.dataset.mathMeta) : {};
            } catch (e) {}
            const isDefault = (!meta.scale || meta.scale === 1) &&
                (!meta.width || meta.width === 'fit-content') &&
                (!meta.align || meta.align === 'center') &&
                (!meta.frameStyle || meta.frameStyle === 'standard');
            blocks.push({
                id: wrapper.getAttribute('data-id'),
                type: 'math',
                content: isDefault ? latex : JSON.stringify({
                    latex: latex,
                    scale: meta.scale || 1,
                    width: meta.width || 'fit-content',
                    align: meta.align || 'center',
                    frameStyle: meta.frameStyle || 'standard'
                }),
                indent: parseInt(wrapper.getAttribute('data-indent') || '0', 10)
            });
            return;
        }

        // Lưu trữ khối HTML Interactive Widget (Embed)
        if (type === 'embed') {
            let embedData = { title: 'Sơ đồ tương tác', html: '', height: 'auto', width: '100%', align: 'center', frameStyle: 'standard' };
            if (contentEl.dataset.embedData) {
                try {
                    embedData = Object.assign(embedData, JSON.parse(contentEl.dataset.embedData));
                } catch (e) {}
            }
            const titleEl = contentEl.querySelector('.embed-title');
            if (titleEl) {
                const t = (titleEl.innerText || titleEl.textContent || '').trim();
                if (t) embedData.title = t;
            }
            blocks.push({
                id: wrapper.getAttribute('data-id'),
                type: 'embed',
                content: JSON.stringify(embedData),
                indent: parseInt(wrapper.getAttribute('data-indent') || '0', 10)
            });
            return;
        }

        // Lưu trữ khối bảng (Table)
        if (type === 'table') {
            const tableEl = contentEl.querySelector('table.word-table') || contentEl.querySelector('table.notion-table');
            const hasHeader = tableEl ? tableEl.classList.contains('has-header') : true;
            const isFullWidth = tableEl ? tableEl.classList.contains('is-fullwidth') : true;
            const tableWidth = (tableEl && tableEl.style.width) ? tableEl.style.width : (isFullWidth ? '100%' : 'max-content');
            const rows = [];
            const rowHeights = [];
            if (tableEl) {
                tableEl.querySelectorAll('tbody tr').forEach(tr => {
                    rowHeights.push(tr.style.height || '');
                    const rowData = [];
                    tr.querySelectorAll('th, td').forEach(cell => {
                        const clone = cell.cloneNode(true);
                        clone.querySelectorAll('.col-resizer, .table-resize-guide, .table-corner-resizer').forEach(el => el.remove());
                        rowData.push(clone.innerHTML.trim());
                    });
                    if (rowData.length > 0) rows.push(rowData);
                });
            }
            const colWidths = [];
            if (tableEl) {
                const colEls = tableEl.querySelectorAll('colgroup col');
                if (colEls.length > 0) {
                    colEls.forEach(col => colWidths.push(col.style.width || ''));
                } else {
                    const firstTr = tableEl.querySelector('tr');
                    if (firstTr) {
                        firstTr.querySelectorAll('th, td').forEach(c => {
                            colWidths.push(c.style.width || '');
                        });
                    }
                }
            }
            blocks.push({
                id: wrapper.getAttribute('data-id'),
                type: 'table',
                content: JSON.stringify({ hasHeader, isFullWidth, tableWidth, rows, colWidths, rowHeights }),
                indent: parseInt(wrapper.getAttribute('data-indent') || '0', 10)
            });
            return;
        }

        // Lưu trữ khối Code (IDE block) giữ nguyên code thuần & cấu hình hiển thị
        if (type === 'code') {
            const rawCode = extractCodeFromDom(contentEl);
            const codeLang = wrapper.getAttribute('data-lang') || 'auto';
            const lineNumbers = wrapper.getAttribute('data-linenums') !== 'false';
            const wordWrap = wrapper.getAttribute('data-wrap') === 'true';
            const blockObj = {
                id: wrapper.getAttribute('data-id'),
                type: 'code',
                content: escapeHtml(rawCode),
                indent: parseInt(wrapper.getAttribute('data-indent') || '0', 10),
                codeLang: codeLang,
                lineNumbers: lineNumbers,
                wordWrap: wordWrap
            };
            if (contentEl.style.color) blockObj.color = contentEl.style.color;
            if (contentEl.style.backgroundColor) blockObj.bgColor = contentEl.style.backgroundColor;
            blocks.push(blockObj);
            return;
        }

        let content = contentEl.innerHTML !== undefined ? contentEl.innerHTML : (contentEl.innerText || '');
        if (content === '<br>' || content === '<div><br></div>') {
            content = '';
        } else {
            content = content.replace(/<br\s*\/?>$/i, '').trim();
        }
        
        // save checked state for todos
        if (type === 'todo') {
            const cb = wrapper.querySelector('.todo-cb');
            if (cb && cb.checked && !content.startsWith('[x] ')) {
                content = '[x] ' + content;
            }
        }
        
        const blockObj = {
            id: wrapper.getAttribute('data-id'),
            type: type,
            content: content,
            indent: parseInt(wrapper.getAttribute('data-indent') || '0', 10)
        };

        if (contentEl.style.color) {
            blockObj.color = contentEl.style.color;
        }
        if (contentEl.style.backgroundColor) {
            blockObj.bgColor = contentEl.style.backgroundColor;
        }
        if (type === 'toggle' || (type && type.startsWith('toggle-'))) {
            const isCollapsed = wrapper.getAttribute('data-collapsed') === 'true' || 
                (wrapper.querySelector('.toggle-icon') && !wrapper.querySelector('.toggle-icon').classList.contains('open'));
            blockObj.collapsed = !!isCollapsed;
        }
        
        blocks.push(blockObj);
    });
    return blocks;
}

function setCaretAtStart(el) {
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
}

function setCaretAtEnd(el) {
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
}

function setCaretAtOffset(el, targetOffset) {
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    if (!sel) return;
    let currentOffset = 0;
    let foundNode = null;
    let nodeOffset = 0;
    
    function traverse(node) {
        if (foundNode) return;
        if (node.nodeType === Node.TEXT_NODE) {
            const len = node.nodeValue.length;
            if (currentOffset + len >= targetOffset) {
                foundNode = node;
                nodeOffset = targetOffset - currentOffset;
                return;
            }
            currentOffset += len;
        } else {
            for (let i = 0; i < node.childNodes.length; i++) {
                traverse(node.childNodes[i]);
                if (foundNode) return;
            }
        }
    }
    
    traverse(el);
    const range = document.createRange();
    if (foundNode) {
        range.setStart(foundNode, Math.min(nodeOffset, foundNode.nodeValue.length));
    } else {
        range.selectNodeContents(el);
        range.collapse(false);
    }
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
}

function updateNumberPrefixes() {
    if (!elements.blockEditor) return;
    const indentCounters = {};
    elements.blockEditor.querySelectorAll('.block-wrapper').forEach(wrapper => {
        const type = wrapper.getAttribute('data-type');
        const indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
        
        if (type === 'number') {
            if (!indentCounters[indent]) indentCounters[indent] = 1;
            const prefixEl = wrapper.querySelector('.block-prefix');
            if (prefixEl) {
                prefixEl.innerHTML = `<span class="number-prefix">${indentCounters[indent]}.</span>`;
                prefixEl.style.display = 'flex';
            }
            indentCounters[indent]++;
            Object.keys(indentCounters).forEach(k => {
                if (parseInt(k, 10) > indent) delete indentCounters[k];
            });
        } else {
            Object.keys(indentCounters).forEach(k => {
                if (parseInt(k, 10) >= indent) delete indentCounters[k];
            });
        }
    });
}

function stripLeadingMarkdownPrefix(target, prefixRegex, fallbackText) {
    let stripped = false;
    const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT, null, false);
    const firstTextNode = walker.nextNode();
    if (firstTextNode && prefixRegex.test(firstTextNode.textContent)) {
        firstTextNode.textContent = firstTextNode.textContent.replace(prefixRegex, '');
        stripped = true;
    }
    if (!stripped) {
        target.innerHTML = fallbackText;
    }
}

function checkMarkdownShortcuts(target) {
    const text = target.innerText || target.textContent || '';

    // 0. Math Equation Block: "$$ " or "$$formula$$"
    const mathMatch = text.match(/^\$\$(.*?)(?:\$\$)?$/s);
    if (mathMatch && (text.startsWith('$$ ') || text.endsWith('$$') || text.trim() === '$$')) {
        EditorHistory.recordBeforeAction();
        const formula = mathMatch[1].trim();
        setBlockType(target, 'math', formula);
        triggerSave();
        return true;
    }

    // 0.1 Table Block: "/table" or "||"
    if (text.trim() === '/table' || text.trim() === '||') {
        EditorHistory.recordBeforeAction();
        setBlockType(target, 'table');
        triggerSave();
        return true;
    }
    
    // 1. Bullet list: "* " or "- "
    const bulletMatch = text.match(/^(\*|-)\s(.*)/s);
    if (bulletMatch) {
        EditorHistory.recordBeforeAction();
        setBlockType(target, 'bullet');
        stripLeadingMarkdownPrefix(target, /^(\*|-)\s/, bulletMatch[2]);
        setCaretAtStart(target);
        triggerSave();
        return true;
    }
    
    // 2. Numbered list: "1. " or "1) "
    const numberMatch = text.match(/^1[\.\)]\s(.*)/s);
    if (numberMatch) {
        EditorHistory.recordBeforeAction();
        setBlockType(target, 'number');
        stripLeadingMarkdownPrefix(target, /^1[\.\)]\s/, numberMatch[1]);
        setCaretAtStart(target);
        updateNumberPrefixes();
        triggerSave();
        return true;
    }
    
    // 3. To-do list: "[] " or "[ ] "
    const todoMatch = text.match(/^(\[\]|\[\s\])\s(.*)/s);
    if (todoMatch) {
        EditorHistory.recordBeforeAction();
        setBlockType(target, 'todo');
        stripLeadingMarkdownPrefix(target, /^(\[\]|\[\s\])\s/, todoMatch[2]);
        setCaretAtStart(target);
        triggerSave();
        return true;
    }
    
    // 4. Heading 1: "# "
    const h1Match = text.match(/^#\s(.*)/s);
    if (h1Match) {
        EditorHistory.recordBeforeAction();
        setBlockType(target, 'h1');
        const wrapper = target.closest('.block-wrapper');
        if (wrapper) {
            wrapper.setAttribute('data-indent', 0);
            wrapper.style.marginLeft = '0px';
        }
        stripLeadingMarkdownPrefix(target, /^#\s/, h1Match[1]);
        setCaretAtStart(target);
        triggerSave();
        return true;
    }
    
    // 5. Heading 2: "## "
    const h2Match = text.match(/^##\s(.*)/s);
    if (h2Match) {
        EditorHistory.recordBeforeAction();
        setBlockType(target, 'h2');
        const wrapper = target.closest('.block-wrapper');
        if (wrapper) {
            let curIndent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
            curIndent = Math.min(curIndent, 1);
            wrapper.setAttribute('data-indent', curIndent);
            wrapper.style.marginLeft = `${curIndent * 24}px`;
        }
        stripLeadingMarkdownPrefix(target, /^##\s/, h2Match[1]);
        setCaretAtStart(target);
        triggerSave();
        return true;
    }
    
    // 6. Heading 3: "### "
    const h3Match = text.match(/^###\s(.*)/s);
    if (h3Match) {
        EditorHistory.recordBeforeAction();
        setBlockType(target, 'h3');
        const wrapper = target.closest('.block-wrapper');
        if (wrapper) {
            let curIndent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
            curIndent = Math.min(curIndent, 2);
            wrapper.setAttribute('data-indent', curIndent);
            wrapper.style.marginLeft = `${curIndent * 24}px`;
        }
        stripLeadingMarkdownPrefix(target, /^###\s/, h3Match[1]);
        setCaretAtStart(target);
        triggerSave();
        return true;
    }
    
    // 7. Quote: "> "
    const quoteMatch = text.match(/^>\s(.*)/s);
    if (quoteMatch) {
        EditorHistory.recordBeforeAction();
        setBlockType(target, 'quote');
        stripLeadingMarkdownPrefix(target, /^>\s/, quoteMatch[1]);
        setCaretAtStart(target);
        triggerSave();
        return true;
    }
    
    // 8. Divider: "---"
    if (text.trim() === '---') {
        EditorHistory.recordBeforeAction();
        setBlockType(target, 'divider');
        const wrapper = target.closest('.block-wrapper');
        const newWrapper = createBlockElement('text', '', generateId(), 0);
        wrapper.parentNode.insertBefore(newWrapper, wrapper.nextSibling);
        newWrapper.querySelector('.block-content').focus();
        triggerSave();
        return true;
    }
    
    // 9. Code block: "```"
    if (text.trim() === '```') {
        EditorHistory.recordBeforeAction();
        setBlockType(target, 'code');
        target.innerHTML = '';
        setCaretAtStart(target);
        triggerSave();
        return true;
    }
    
    return false;
}

function selectBlockAndShowMenu(wrapper) {
    if (!wrapper) return;
    const contentEl = wrapper.querySelector('.block-content');
    const currentType = wrapper.getAttribute('data-type') || 'text';
    
    // Nếu là khối bảng (table), bảng có thanh công cụ riêng, không hiện toolbar văn bản che bảng
    if (currentType === 'table') {
        clearBlockSelection();
        return;
    }
    
    // 1. Đưa block này vào selectedBlockWrappers và đánh dấu is-block-selected ("chọn cả dòng")
    clearBlockSelection();
    wrapper.classList.add('is-block-selected');
    wrapper.classList.add('is-focused');
    selectedBlockWrappers = [wrapper];
    activeBlockId = wrapper.getAttribute('data-id');
    activeBlockElement = contentEl || wrapper;

    wrapper.setAttribute('tabindex', '-1');
    wrapper.focus();

    if (contentEl && contentEl.contentEditable !== 'false') {
        contentEl.focus();
        const range = document.createRange();
        range.selectNodeContents(contentEl);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
    }
    
    updateBlockTypeBadge(currentType);
    
    // 4. Open Floating Toolbar right above this block
    const toolbar = document.getElementById('floating-toolbar');
    if (!toolbar) return;
    
    toolbar.style.display = 'flex';
    const rect = wrapper.getBoundingClientRect();
    const tbWidth = toolbar.offsetWidth || 340;
    const tbHeight = toolbar.offsetHeight || 260;
    
    let top = rect.top - tbHeight - 10;
    if (top < 10) {
        top = rect.bottom + 8;
    }
    let left = rect.left + 24;
    if (left + tbWidth > window.innerWidth - 16) {
        left = window.innerWidth - tbWidth - 16;
    }
    if (left < 16) left = 16;
    
    toolbar.style.top = `${top}px`;
    toolbar.style.left = `${left}px`;
    
    // Open type dropdown automatically for instant 1-click conversion
    const typeDropdown = document.getElementById('nft-type-dropdown');
    if (typeDropdown) {
        typeDropdown.style.display = 'block';
    }
}

function createBlockElement(type, content, id = generateId(), indent = 0, color = null, bgColor = null, collapsed = false, blockMeta = null) {
    const wrapper = document.createElement('div');
    wrapper.className = 'block-wrapper';
    wrapper.setAttribute('data-id', id);
    wrapper.setAttribute('data-indent', indent);
    wrapper.style.marginLeft = `${indent * 24}px`;
    if (collapsed && (type === 'toggle' || (type && type.startsWith('toggle-')))) {
        wrapper.setAttribute('data-collapsed', 'true');
    }

    wrapper.innerHTML = `
        <div class="block-handle" contenteditable="false" title="Bấm để chọn dòng hoặc đổi kiểu khối, giữ để kéo"><i class="ri-drag-move-2-line"></i></div>
        <div class="block-prefix" contenteditable="false"></div>
        <div class="block-content" contenteditable="true"></div>
    `;
    
    const contentEl = wrapper.querySelector('.block-content');
    const handleEl = wrapper.querySelector('.block-handle');
    const prefixEl = wrapper.querySelector('.block-prefix');
    
    if (type !== 'image' && type !== 'math' && type !== 'table' && type !== 'code' && type !== 'embed') {
        contentEl.innerHTML = content;
    }

    setBlockType(contentEl, type, content, blockMeta);

    if (color) contentEl.style.color = color;
    if (bgColor) contentEl.style.backgroundColor = bgColor;
    if (collapsed && (type === 'toggle' || (type && type.startsWith('toggle-')))) {
        const icon = wrapper.querySelector('.toggle-icon');
        if (icon) icon.classList.remove('open');
    }
    
    // Handle click to select line and show block menu
    if (handleEl) {
        handleEl.addEventListener('click', (e) => {
            e.stopPropagation();
            selectBlockAndShowMenu(wrapper);
        });
    }

    // Cho phép nhấp vào vùng prefix của toggle để đóng/mở mượt mà
    if (prefixEl) {
        prefixEl.addEventListener('click', (e) => {
            const icon = prefixEl.querySelector('.toggle-icon');
            if (icon && e.target !== icon) {
                toggleBlockOpen(icon, e);
            }
        });
    }

    // Event listeners
    contentEl.addEventListener('keydown', handleBlockKeydown);
    contentEl.addEventListener('input', handleBlockInput);
    contentEl.addEventListener('paste', handleBlockPaste);
    contentEl.addEventListener('focus', () => { 
        activeBlockElement = contentEl;
        activeBlockId = id;
    });

    return wrapper;
}

function openSearchModal() {
    const modal = document.getElementById('search-modal');
    modal.style.display = 'flex';
    const input = document.getElementById('search-input');
    input.focus();
    input.value = '';
    renderSearchResults('');
    
    input.oninput = (e) => renderSearchResults(e.target.value);
}

function renderSearchResults(query) {
    const resultsContainer = document.getElementById('search-results');
    resultsContainer.innerHTML = '';
    query = query.toLowerCase();
    
    Object.values(appState.pages).forEach(page => {
        let match = false;
        if (page.title.toLowerCase().includes(query)) match = true;
        
        if (match || query === '') {
            const div = document.createElement('div');
            div.className = 'search-result-item';
            div.innerHTML = `<span>${page.icon}</span> <span>${page.title || 'Untitled'}</span>`;
            div.onclick = () => {
                openPage(page.id);
                document.getElementById('search-modal').style.display = 'none';
            };
            resultsContainer.appendChild(div);
        }
    });
}

function toggleTodo(cb) {
    const contentEl = cb.closest('.block-wrapper').querySelector('.block-content');
    if (cb.checked) {
        contentEl.style.textDecoration = 'line-through';
        contentEl.style.opacity = '0.5';
    } else {
        contentEl.style.textDecoration = 'none';
        contentEl.style.opacity = '1';
    }
    triggerSave();
}

function toggleBlockOpen(icon, e) {
    if (e) {
        e.stopPropagation();
        e.preventDefault();
    }
    icon.classList.toggle('open');
    const wrapper = icon.closest('.block-wrapper');
    if (!wrapper) return;
    const myIndent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
    const isOpen = icon.classList.contains('open');
    
    wrapper.setAttribute('data-collapsed', isOpen ? 'false' : 'true');
    
    let next = wrapper.nextElementSibling;
    let skipChildIndent = null;
    
    while (next && next.classList.contains('block-wrapper')) {
        const nextIndent = parseInt(next.getAttribute('data-indent') || '0', 10);
        if (nextIndent <= myIndent) break; // Ra khỏi phạm vi con của toggle này
        
        if (isOpen) {
            // Đang mở toggle: hiển thị các khối con trực tiếp
            if (skipChildIndent !== null) {
                if (nextIndent > skipChildIndent) {
                    next = next.nextElementSibling;
                    continue; // Bỏ qua vì nằm trong một toggle con đang đóng
                } else {
                    skipChildIndent = null; // Đã ra khỏi toggle con đóng đó
                }
            }
            
            next.style.display = 'flex';
            
            // Nếu khối con này lại là một toggle và đang đóng, không mở các cháu chắt của nó
            const nextType = next.getAttribute('data-type') || '';
            const isChildCollapsed = next.getAttribute('data-collapsed') === 'true' || 
                (next.querySelector('.toggle-icon') && !next.querySelector('.toggle-icon').classList.contains('open'));
            if (isChildCollapsed && (nextType === 'toggle' || nextType.startsWith('toggle-'))) {
                skipChildIndent = nextIndent;
            }
        } else {
            // Đang đóng toggle: ẩn toàn bộ các con, cháu phía dưới
            next.style.display = 'none';
        }
        next = next.nextElementSibling;
    }

    saveLocalToggleStateOnly();
}

function focusFirstBlockOrCreate() {
    const firstBlock = elements.blockEditor.querySelector('.block-content');
    if (firstBlock) {
        firstBlock.focus();
    } else {
        const newBlock = createBlockElement('text', '');
        elements.blockEditor.appendChild(newBlock);
        newBlock.querySelector('.block-content').focus();
    }
}

function handleBlockKeydown(e) {
    const target = e.target;
    const wrapper = target.closest('.block-wrapper');
    if (!wrapper) return;

    // Điều hướng bàn phím khi Menu lệnh Slash ('/') đang mở
    if (elements.slashMenu && elements.slashMenu.style.display === 'block') {
        const visibleItems = Array.from(elements.slashMenu.querySelectorAll('.slash-menu-item')).filter(it => it.style.display !== 'none');
        if (visibleItems.length > 0) {
            let selectedIdx = visibleItems.findIndex(it => it.classList.contains('selected'));
            if (e.key === 'ArrowDown') {
                e.preventDefault();
                visibleItems.forEach(it => it.classList.remove('selected'));
                selectedIdx = (selectedIdx + 1) % visibleItems.length;
                visibleItems[selectedIdx].classList.add('selected');
                visibleItems[selectedIdx].scrollIntoView({ block: 'nearest' });
                return;
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault();
                visibleItems.forEach(it => it.classList.remove('selected'));
                selectedIdx = (selectedIdx - 1 + visibleItems.length) % visibleItems.length;
                visibleItems[selectedIdx].classList.add('selected');
                visibleItems[selectedIdx].scrollIntoView({ block: 'nearest' });
                return;
            }
            if (e.key === 'Enter') {
                e.preventDefault();
                const targetItem = selectedIdx >= 0 ? visibleItems[selectedIdx] : visibleItems[0];
                const itemType = targetItem.getAttribute('data-type');
                applySlashCommand(itemType);
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                closeSlashMenu();
                return;
            }
        }
    }
    
    const curBlockType = target.getAttribute('data-type') || wrapper.getAttribute('data-type') || 'text';

    // Xử lý phím riêng cho khối Code (IDE-style: Enter xuống dòng trong khung, Shift/Ctrl+Enter thoát khối, Tab thụt 4 space)
    if (curBlockType === 'code') {
        if (e.key === 'Tab') {
            e.preventDefault();
            EditorHistory.recordBeforeAction();
            const offsets = getCodeSelectionOffsets(target);
            const raw = extractCodeFromDom(target);
            const start = offsets.inEl ? offsets.start : raw.length;
            const end = offsets.inEl ? offsets.end : raw.length;
            const nextCode = raw.slice(0, start) + '    ' + raw.slice(end);
            applyRawCodeAndHighlight(wrapper, target, nextCode, true, start + 4);
            triggerSave();
            EditorHistory.updateLastSnapshot();
            return;
        }
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || e.shiftKey)) {
            e.preventDefault();
            EditorHistory.record(true);
            const indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
            const newWrapper = createBlockElement('text', '', generateId(), indent);
            wrapper.parentNode.insertBefore(newWrapper, wrapper.nextSibling);
            const newContent = newWrapper.querySelector('.block-content');
            if (newContent) setCaretAtStart(newContent);
            triggerSave();
            return;
        }
        if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            EditorHistory.record(true);
            const offsets = getCodeSelectionOffsets(target);
            const raw = extractCodeFromDom(target);
            const start = offsets.inEl ? offsets.start : raw.length;
            const end = offsets.inEl ? offsets.end : raw.length;
            const nextCode = raw.slice(0, start) + '\n' + raw.slice(end);
            applyRawCodeAndHighlight(wrapper, target, nextCode, true, start + 1);
            triggerSave();
            return;
        }
        if (e.key === 'Backspace') {
            const offsets = getCodeSelectionOffsets(target);
            const raw = extractCodeFromDom(target);
            if (offsets.inEl && offsets.start === 0 && offsets.end === 0 && raw === '') {
                e.preventDefault();
                EditorHistory.record(true);
                setBlockType(target, 'text');
                updateNumberPrefixes();
                closeSlashMenu();
                triggerSave();
                return;
            }
        }
        if (e.key === 'ArrowDown') {
            const offsets = getCodeSelectionOffsets(target);
            const raw = extractCodeFromDom(target);
            if (offsets.inEl && offsets.end === raw.length) {
                e.preventDefault();
                const nextW = wrapper.nextElementSibling;
                if (nextW && nextW.querySelector('.block-content')) {
                    const c = nextW.querySelector('.block-content');
                    if (c.contentEditable !== 'false') {
                        c.focus();
                        setCaretAtStart(c);
                        return;
                    }
                }
                const indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
                const newWrapper = createBlockElement('text', '', generateId(), indent);
                wrapper.parentNode.insertBefore(newWrapper, wrapper.nextSibling);
                const newContent = newWrapper.querySelector('.block-content');
                if (newContent) setCaretAtStart(newContent);
                triggerSave();
                return;
            }
        }
        return;
    }

    // Handle Indentation with Tab
    if (e.key === 'Tab') {
        e.preventDefault();
        EditorHistory.recordBeforeAction();
        let indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
        const blockType = target.getAttribute('data-type') || wrapper.getAttribute('data-type') || 'text';
        
        // Headings indentation rules:
        // H1 / toggle-h1: luôn giữ cấp 0 (không lùi dòng)
        if (blockType === 'h1' || blockType === 'toggle-h1') {
            wrapper.setAttribute('data-indent', 0);
            wrapper.style.marginLeft = '0px';
            return;
        }

        if (e.shiftKey) {
            indent = Math.max(0, indent - 1);
        } else {
            let maxIndent = 4;
            if (blockType === 'h2' || blockType === 'toggle-h2') maxIndent = 1;
            if (blockType === 'h3' || blockType === 'toggle-h3') maxIndent = 2;
            indent = Math.min(maxIndent, indent + 1);
        }
        wrapper.setAttribute('data-indent', indent);
        wrapper.style.marginLeft = `${indent * 24}px`;
        updateNumberPrefixes();
        triggerSave();
        EditorHistory.updateLastSnapshot();
        return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        EditorHistory.record(true);
        
        let indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
        const type = target.getAttribute('data-type') || 'text';
        const rawText = target.innerText ? target.innerText.trim() : '';
        
        // 1. If block is empty
        if (rawText === '') {
            if (type !== 'text') {
                // Revert to plain text if special block (bullet, number, todo, heading, quote, etc.)
                setBlockType(target, 'text');
                updateNumberPrefixes();
                closeSlashMenu();
                triggerSave();
                return;
            } else if (indent > 0) {
                // Outdent if plain text and indented
                indent = indent - 1;
                wrapper.setAttribute('data-indent', indent);
                wrapper.style.marginLeft = `${indent * 24}px`;
                triggerSave();
                return;
            }
        }
        
        // 2. If block has content, split content at cursor!
        let beforeHtml = '';
        let afterHtml = '';
        const sel = window.getSelection();
        if (sel && sel.rangeCount) {
            const range = sel.getRangeAt(0);
            
            // Delete selection if user highlighted text
            range.deleteContents();
            
            // Range for content AFTER the cursor
            const afterRange = document.createRange();
            afterRange.selectNodeContents(target);
            afterRange.setStart(range.startContainer, range.startOffset);
            
            const afterFragment = afterRange.cloneContents();
            const tempDiv = document.createElement('div');
            tempDiv.appendChild(afterFragment);
            afterHtml = tempDiv.innerHTML;
            
            // Delete after content from target
            afterRange.deleteContents();
            beforeHtml = target.innerHTML;
        } else {
            beforeHtml = target.innerHTML;
            afterHtml = '';
        }
        
        // Determine type of the new block
        let newType = 'text';
        if (type === 'bullet' || type === 'number' || type === 'todo') {
            newType = type; // Continue list!
        }
        
        // Auto-indent if creating a new block after a toggle
        if (type === 'toggle' || (type && type.startsWith('toggle-'))) {
            indent = indent + 1;
            const icon = wrapper.querySelector('.toggle-icon');
            if (icon && !icon.classList.contains('open')) {
                toggleBlockOpen(icon);
            }
        } else if (type === 'h1') {
            indent = 0; // Khối mới dưới H1 luôn về cấp 0
        } else if (type === 'h2') {
            indent = Math.min(indent, 1);
        } else if (type === 'h3') {
            indent = Math.min(indent, 2);
        }
        
        // Create the new block with the content after cursor!
        const newWrapper = createBlockElement(newType, afterHtml, generateId(), indent);
        wrapper.parentNode.insertBefore(newWrapper, wrapper.nextSibling);
        
        if (newType === 'number' || type === 'number') {
            updateNumberPrefixes();
        }
        
        // Put cursor at the start of the new block
        const newContent = newWrapper.querySelector('.block-content');
        if (newContent) {
            setCaretAtStart(newContent);
        }
        
        closeSlashMenu();
        triggerSave();
        return;
    }
    
    if (e.key === 'Backspace') {
        const sel = window.getSelection();
        if (sel && sel.isCollapsed && sel.rangeCount) {
            const range = sel.getRangeAt(0);
            
            // Check if caret is at the beginning of the target
            let isAtBeginning = false;
            if (range.startOffset === 0) {
                if (range.startContainer === target || range.startContainer === target.firstChild || target.childNodes.length === 0) {
                    isAtBeginning = true;
                } else {
                    let prevNode = range.startContainer.previousSibling;
                    isAtBeginning = true;
                    while (prevNode) {
                        if (prevNode.textContent && prevNode.textContent.length > 0) {
                            isAtBeginning = false;
                            break;
                        }
                        prevNode = prevNode.previousSibling;
                    }
                }
            }
            
            if (isAtBeginning) {
                const type = target.getAttribute('data-type');
                let indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
                
                // 1. If not plain text, revert to plain text first (keeps text!)
                if (type && type !== 'text') {
                    e.preventDefault();
                    EditorHistory.record(true);
                    setBlockType(target, 'text');
                    updateNumberPrefixes();
                    closeSlashMenu();
                    triggerSave();
                    return;
                }
                
                // 2. If indented, outdent first!
                if (indent > 0) {
                    e.preventDefault();
                    EditorHistory.record(true);
                    indent = indent - 1;
                    wrapper.setAttribute('data-indent', indent);
                    wrapper.style.marginLeft = `${indent * 24}px`;
                    triggerSave();
                    return;
                }
                
                // 3. Otherwise merge with previous block!
                const prev = wrapper.previousElementSibling;
                if (prev && prev.classList.contains('block-wrapper')) {
                    const prevType = prev.getAttribute('data-type');
                    // Nếu block phía trước là ảnh, divider, math, table hoặc embed -> Xóa ngay dòng phía trước
                    if (prevType === 'image' || prevType === 'divider' || prevType === 'math' || prevType === 'table' || prevType === 'embed') {
                        e.preventDefault();
                        EditorHistory.recordBeforeAction();
                        prev.remove();
                        updateNumberPrefixes();
                        triggerSave();
                        EditorHistory.updateLastSnapshot();
                        showToast('🗑️ Đã xóa dòng phía trước');
                        return;
                    }

                    e.preventDefault();
                    EditorHistory.record(true);
                    const prevContent = prev.querySelector('.block-content');
                    if (prevContent) {
                        if (prevType === 'code') {
                            const prevCode = extractCodeFromDom(prevContent);
                            const curText = target.innerText || '';
                            const joinOffset = prevCode.length;
                            const combined = prevCode + (curText ? curText : '');
                            applyRawCodeAndHighlight(prev, prevContent, combined, true, joinOffset);
                            wrapper.remove();
                            updateNumberPrefixes();
                            triggerSave();
                            return;
                        }
                        const prevTextLen = prevContent.innerText ? prevContent.innerText.length : 0;
                        const currentHtml = target.innerHTML;
                        
                        if (currentHtml && currentHtml !== '<br>') {
                            prevContent.innerHTML += currentHtml;
                        }
                        
                        wrapper.remove();
                        updateNumberPrefixes();
                        
                        setCaretAtOffset(prevContent, prevTextLen);
                        triggerSave();
                        return;
                    }
                }
            }
        }
    }

    // Forward Delete key handler: xóa dòng ảnh, divider hoặc math phía dưới nếu con trỏ ở cuối dòng
    if (e.key === 'Delete') {
        const sel = window.getSelection();
        if (sel && sel.isCollapsed && sel.rangeCount) {
            const range = sel.getRangeAt(0);
            let isAtEnd = false;
            if (range.endOffset >= (range.endContainer.textContent || '').length) {
                let nextNode = range.endContainer.nextSibling;
                isAtEnd = true;
                while (nextNode) {
                    if (nextNode.textContent && nextNode.textContent.length > 0) {
                        isAtEnd = false;
                        break;
                    }
                    nextNode = nextNode.nextSibling;
                }
            }
            if (isAtEnd) {
                const next = wrapper.nextElementSibling;
                if (next && next.classList.contains('block-wrapper')) {
                    const nextType = next.getAttribute('data-type');
                    if (nextType === 'image' || nextType === 'divider' || nextType === 'math' || nextType === 'table' || nextType === 'embed') {
                        e.preventDefault();
                        EditorHistory.record(true);
                        next.remove();
                        updateNumberPrefixes();
                        triggerSave();
                        showToast('🗑️ Đã xóa dòng phía dưới');
                        return;
                    }
                }
            }
        }
    }
}

function handleBlockInput(e) {
    const target = e.target;
    const wrapper = target.closest('.block-wrapper');
    if (wrapper) {
        activeBlockId = wrapper.getAttribute('data-id');
        activeBlockElement = target;
    }
    EditorHistory.record(false, e);

    const blockType = target.getAttribute('data-type') || (wrapper ? wrapper.getAttribute('data-type') : '') || 'text';
    if (blockType === 'code') {
        updateCodeLineNumbers(wrapper, target);
        if (target.dataset.composing !== '1') {
            scheduleCodeBlockHighlight(wrapper, target);
        }
        closeSlashMenu();
        triggerSave();
        return;
    }
    
    // Check for Word/Markdown shortcuts: "- ", "1. ", "[] ", "# ", etc.
    const converted = checkMarkdownShortcuts(target);
    if (converted) {
        closeSlashMenu();
        return;
    }

    // Auto-convert inline `lệnh` into highlighted Tech Node pill
    if (tryAutoConvertInlineCodeOnInput(target, e)) {
        closeSlashMenu();
        return;
    }
    
    const text = target.innerText || target.textContent || '';
    const match = text.match(/\/([a-zA-Z0-9_-]*)$/);
    if (match) {
        const query = match[1].toLowerCase();
        openSlashMenu(target, query);
    } else {
        closeSlashMenu();
    }
    triggerSave();
}

function tryAutoConvertInlineCodeOnInput(target, e) {
    if (!target || !e || e.data !== '`' || target.dataset.composing === '1') return false;
    const isCell = target.tagName === 'TH' || target.tagName === 'TD';
    const blockType = isCell ? 'text' : (target.getAttribute('data-type') || 'text');
    if (!isCell && ['code', 'math', 'table', 'image', 'divider', 'toc', 'embed'].includes(blockType)) return false;

    const sel = window.getSelection();
    if (!sel || !sel.isCollapsed || sel.rangeCount === 0) return false;
    const range = sel.getRangeAt(0);
    const node = range.startContainer;
    if (!node || node.nodeType !== Node.TEXT_NODE) return false;
    if (node.parentElement && node.parentElement.closest('code')) return false;

    const offset = range.startOffset;
    const before = node.nodeValue.slice(0, offset);
    const m = before.match(/`([^`\n]{1,120})`$/);
    if (!m) return false;
    if (m.index > 0 && before[m.index - 1] === '`') return false;

    EditorHistory.recordBeforeAction();
    const prefixStr = node.nodeValue.slice(0, m.index);
    const suffixStr = node.nodeValue.slice(offset);

    const codeEl = document.createElement('code');
    codeEl.className = 'inline-code tech-pill-amber';
    codeEl.textContent = m[1];

    const parent = node.parentNode;
    if (prefixStr) parent.insertBefore(document.createTextNode(prefixStr), node);
    parent.insertBefore(codeEl, node);

    const afterNode = document.createTextNode(suffixStr ? suffixStr : '\u00A0');
    parent.insertBefore(afterNode, node);
    parent.removeChild(node);

    const newRange = document.createRange();
    newRange.setStart(afterNode, suffixStr ? 0 : 1);
    newRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(newRange);

    triggerSave();
    EditorHistory.updateLastSnapshot();
    return true;
}

function extractCleanInlineHtml(html) {
    if (!html) return '';
    try {
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');
        const body = doc.body;
        if (!body) return '';
        body.querySelectorAll('script, style, meta, link').forEach(el => el.remove());
        const blocks = body.querySelectorAll('p, div, h1, h2, h3, h4, h5, h6, li, table, pre, blockquote');
        if (blocks.length <= 1) {
            const inner = blocks.length === 1 ? blocks[0].innerHTML : body.innerHTML;
            return inner.trim();
        }
    } catch (e) {}
    return '';
}

function formatInlineMarkdown(text) {
    if (!text) return '';
    let working = String(text);

    // 1. Tách & bảo vệ inline code `...` trước (kể cả nằm trong **bold** hoặc tiêu đề)
    const codeTokens = [];
    working = working.replace(/`([^`\n]+)`/g, (full, codeBody) => {
        const idx = codeTokens.length;
        codeTokens.push(`<code class="inline-code tech-pill-amber">${escapeHtml(codeBody)}</code>`);
        return `\u0000ICODE${idx}\u0000`;
    });

    // 2. Tách & render inline math \(...\) và $...$ bằng KaTeX
    const mathTokens = [];
    const renderInlineTex = (rawTex) => {
        const tex = typeof sanitizeLatexForKatex === 'function'
            ? sanitizeLatexForKatex(rawTex)
            : String(rawTex || '').trim();
        let innerHtml = '';
        let renderedByKatex = false;
        if (typeof window !== 'undefined' && typeof window.katex !== 'undefined') {
            try {
                innerHtml = window.katex.renderToString(tex, {
                    displayMode: false,
                    throwOnError: false,
                    trust: true,
                    output: 'html'
                });
                renderedByKatex = true;
            } catch (e) {
                innerHtml = escapeHtml(tex);
            }
        } else {
            innerHtml = escapeHtml(tex);
        }
        const idx = mathTokens.length;
        const cls = renderedByKatex ? 'inline-math' : 'inline-math inline-math-fallback';
        mathTokens.push(`<span class="${cls}" contenteditable="false" data-latex="${escapeHtml(tex)}">${innerHtml}</span>`);
        return `\u0000IMATH${idx}\u0000`;
    };

    working = working.replace(/\\\(([^\n]+?)\\\)/g, (full, innerTex) => {
        const t = innerTex.trim();
        return t ? renderInlineTex(t) : full;
    });

    working = working.replace(/(^|[^\\$])\$(?!\$)((?:\\\$|[^$\n])+?)\$/g, (full, prefix, innerTex) => {
        if (!innerTex || /^\s|\s$/.test(innerTex)) return full;
        if (/^[\d.,\s]+$/.test(innerTex)) return full;
        return prefix + renderInlineTex(innerTex);
    });

    // 3. Escape HTML phần văn bản thường
    let out = escapeHtml(working);

    // 4. Chuyển **in đậm** (giữ nguyên các placeholder ICODE/IMATH bên trong)
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

    // 5. Khôi phục toàn bộ inline math & inline code
    out = out.replace(/\u0000IMATH(\d+)\u0000/g, (_, idx) => mathTokens[Number(idx)] || '');
    out = out.replace(/\u0000ICODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '');

    return out;
}

function decodeHtmlEntities(str) {
    if (!str) return '';
    const temp = document.createElement('div');
    temp.innerHTML = String(str).replace(/<br\s*\/?>/gi, '\n');
    return extractCodeFromDom(temp);
}

// ==========================================================================
// IDE CODE BLOCK ENGINE (SYNTAX HIGHLIGHTING, LANGUAGE DETECT, LINE NUMBERS, PASTE TOGGLE)
// ==========================================================================

const CODE_LANG_LABELS = {
    auto: 'Auto',
    c: 'C / C++',
    python: 'Python',
    js: 'JavaScript / TS',
    html: 'HTML / CSS',
    sql: 'SQL',
    java: 'Java / C#',
    bash: 'Bash / Shell',
    json: 'JSON',
    text: 'Plain Text'
};

function normalizeCodeLang(lang) {
    const l = String(lang || '').trim().toLowerCase();
    if (!l || l === 'auto') return 'auto';
    if (['c', 'cpp', 'c++', 'h', 'hpp', 'cc', 'cxx', 'arduino', 'ino'].includes(l)) return 'c';
    if (['py', 'python', 'python3'].includes(l)) return 'python';
    if (['js', 'jsx', 'ts', 'tsx', 'javascript', 'typescript', 'node'].includes(l)) return 'js';
    if (['html', 'htm', 'xml', 'svg', 'css', 'scss', 'less'].includes(l)) return 'html';
    if (['sql', 'mysql', 'postgres', 'postgresql', 'sqlite'].includes(l)) return 'sql';
    if (['java', 'cs', 'csharp', 'c#', 'kt', 'kotlin'].includes(l)) return 'java';
    if (['sh', 'bash', 'zsh', 'shell', 'cmd', 'powershell', 'ps1', 'bat'].includes(l)) return 'bash';
    if (['json', 'jsonc'].includes(l)) return 'json';
    if (['txt', 'text', 'plain', 'plaintext'].includes(l)) return 'text';
    return 'auto';
}

function detectCodeLanguage(code) {
    const src = String(code || '').trim();
    if (!src) return 'text';

    if ((src.startsWith('{') && src.endsWith('}')) || (src.startsWith('[') && src.endsWith(']'))) {
        try {
            JSON.parse(src);
            return 'json';
        } catch (e) {}
    }

    if (/<!DOCTYPE\s+html|<html\b|<\/(?:div|span|p|body|head|script|style|section|table|ul|li|h[1-6])>/i.test(src) ||
        (/^[.#a-zA-Z_-][^{]*\{[^}]*:[^}]*\}/m.test(src) && !/\b(function|const|let|var|int|void|def)\b/.test(src))) {
        return 'html';
    }

    if (/\b(SELECT\s+[\s\S]+?\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/i.test(src)) {
        return 'sql';
    }

    if (/^\s*#\s*(include|define|ifdef|ifndef|pragma)\b/m.test(src) ||
        /\b(printf|scanf|malloc|calloc|free|sizeof)\s*\(/.test(src) ||
        /\bstd::|\bcout\s*<<|\bcin\s*>>|\bint\s+main\s*\(/.test(src) ||
        /\buint(?:8|16|32|64)_t\b/.test(src)) {
        return 'c';
    }

    if (/\bdef\s+\w+\s*\([^)]*\)\s*:/.test(src) ||
        /\bif\s+__name__\s*==\s*['"]__main__['"]/.test(src) ||
        /\bfrom\s+\w+\s+import\s+/.test(src) ||
        (/\b(?:elif|lambda|yield)\b/.test(src) && !/[;{}]/.test(src)) ||
        (/\bprint\s*\(/.test(src) && !/;/.test(src))) {
        return 'python';
    }

    if (/\bpublic\s+(?:static\s+)?(?:class|void|int|String|boolean)\b/.test(src) ||
        /\bSystem\.out\.print|\bConsole\.WriteLine/.test(src) ||
        /\busing\s+System\b|\bnamespace\s+\w+/.test(src)) {
        return 'java';
    }

    if (/^\s*#!\/(?:usr\/bin\/env\s+|bin\/)(?:ba)?sh/m.test(src) ||
        /^\s*(?:sudo|apt(?:-get)?|npm|yarn|pnpm|git|pip|python3?|docker|curl|chmod|mkdir|cd|export)\s+/m.test(src)) {
        return 'bash';
    }

    if (/\b(const|let|var|function|async|await|export|import)\b/.test(src) ||
        /=>|===|!==|\bconsole\.(?:log|warn|error)\s*\(|\bdocument\.(?:getElementById|querySelector)/.test(src)) {
        return 'js';
    }

    return 'text';
}

const CODE_LANG_SPECS = {
    c: {
        keywords: new Set(['auto', 'break', 'case', 'const', 'continue', 'default', 'do', 'else', 'enum', 'extern', 'for', 'goto', 'if', 'inline', 'register', 'restrict', 'return', 'sizeof', 'static', 'struct', 'switch', 'typedef', 'union', 'volatile', 'while', 'class', 'public', 'private', 'protected', 'namespace', 'using', 'template', 'typename', 'virtual', 'override', 'new', 'delete', 'try', 'catch', 'throw', 'true', 'false', 'nullptr', 'NULL', 'std', 'cout', 'cin', 'endl']),
        types: new Set(['void', 'char', 'short', 'int', 'long', 'float', 'double', 'signed', 'unsigned', 'bool', 'size_t', 'ssize_t', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t', 'int8_t', 'int16_t', 'int32_t', 'int64_t', 'string', 'vector', 'map', 'FILE']),
        regex: /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(^[ \t]*#[a-zA-Z_]\w*[^\n]*)|(\b(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[uUlLfF]*)\b)|(\b[A-Za-z_]\w*\b)/gm
    },
    python: {
        keywords: new Set(['False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield', 'self']),
        types: new Set(['int', 'float', 'str', 'bool', 'list', 'dict', 'set', 'tuple', 'range', 'len', 'print', 'input', 'open', 'enumerate', 'zip', 'map', 'filter', 'sum', 'min', 'max', 'abs', 'type', 'isinstance', 'Exception']),
        regex: /(#[^\n]*)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(\B@[A-Za-z_]\w*)|(\b(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b)|(\b[A-Za-z_]\w*\b)/gm
    },
    js: {
        keywords: new Set(['async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'with', 'yield', 'interface', 'type', 'implements']),
        types: new Set(['Array', 'Boolean', 'Date', 'Error', 'Function', 'JSON', 'Map', 'Math', 'Number', 'Object', 'Promise', 'RegExp', 'Set', 'String', 'Symbol', 'console', 'document', 'window', 'navigator', 'localStorage', 'fetch', 'setTimeout', 'setInterval']),
        regex: /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|(`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(\b(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b)|(\b[A-Za-z_$][\w$]*\b)/gm
    },
    java: {
        keywords: new Set(['abstract', 'assert', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'do', 'else', 'enum', 'extends', 'final', 'finally', 'for', 'if', 'implements', 'import', 'instanceof', 'interface', 'native', 'new', 'package', 'private', 'protected', 'public', 'return', 'static', 'super', 'switch', 'synchronized', 'this', 'throw', 'throws', 'try', 'void', 'volatile', 'while', 'true', 'false', 'null', 'namespace', 'using', 'var', 'async', 'await', 'override']),
        types: new Set(['boolean', 'byte', 'char', 'double', 'float', 'int', 'long', 'short', 'string', 'String', 'Object', 'Integer', 'Double', 'List', 'ArrayList', 'Map', 'HashMap', 'Set', 'System', 'Console']),
        regex: /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(@[A-Za-z_]\w*)|(\b(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?[fFdDlL]?)\b)|(\b[A-Za-z_]\w*\b)/gm
    },
    sql: {
        keywords: new Set(['SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'ALTER', 'DROP', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'OUTER', 'ON', 'AS', 'AND', 'OR', 'NOT', 'NULL', 'IS', 'IN', 'LIKE', 'BETWEEN', 'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'DISTINCT', 'UNION', 'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'DEFAULT', 'TRUE', 'FALSE']),
        types: new Set(['INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'VARCHAR', 'CHAR', 'TEXT', 'BOOLEAN', 'BOOL', 'DATE', 'DATETIME', 'TIMESTAMP', 'FLOAT', 'DOUBLE', 'DECIMAL', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX']),
        regex: /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:\\.|''|[^'\n])*'|"(?:\\.|[^"\\\n])*")|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)/gm,
        caseInsensitive: true
    },
    bash: {
        keywords: new Set(['if', 'then', 'else', 'elif', 'fi', 'case', 'esac', 'for', 'while', 'until', 'do', 'done', 'in', 'function', 'return', 'exit', 'export', 'local', 'readonly', 'source', 'true', 'false']),
        types: new Set(['echo', 'cd', 'ls', 'mkdir', 'rm', 'cp', 'mv', 'cat', 'grep', 'sed', 'awk', 'find', 'curl', 'wget', 'git', 'npm', 'node', 'python', 'python3', 'pip', 'sudo', 'apt', 'chmod', 'chown', 'docker']),
        regex: /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*')|(\$[A-Za-z_]\w*|\$\{[^}]+\})|(\b\d+\b)|(\b[A-Za-z_][\w-]*\b)/gm
    }
};

function highlightCodeSyntax(rawCode, lang = 'auto') {
    const code = String(rawCode || '').replace(/\r\n?/g, '\n');
    if (!code) return '';
    const effective = (lang === 'auto' || !lang) ? detectCodeLanguage(code) : normalizeCodeLang(lang);
    if (effective === 'text') return escapeHtml(code);

    if (effective === 'json') {
        const re = /("(?:\\.|[^"\\\n])*")(\s*:)?|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(\b(?:true|false|null)\b)/g;
        let out = '';
        let last = 0;
        let m;
        while ((m = re.exec(code)) !== null) {
            if (m.index > last) out += escapeHtml(code.slice(last, m.index));
            if (m[1]) {
                out += m[2]
                    ? `<span class="tok-type">${escapeHtml(m[1])}</span>${escapeHtml(m[2])}`
                    : `<span class="tok-str">${escapeHtml(m[1])}</span>`;
            } else if (m[3]) {
                out += `<span class="tok-num">${escapeHtml(m[3])}</span>`;
            } else if (m[4]) {
                out += `<span class="tok-kw">${escapeHtml(m[4])}</span>`;
            }
            last = re.lastIndex;
        }
        if (last < code.length) out += escapeHtml(code.slice(last));
        return out;
    }

    if (effective === 'html') {
        const re = /(<!--[\s\S]*?-->|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(<\/?[a-zA-Z][\w-]*)|(\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms)?\b|#[0-9a-fA-F]{3,8}\b)|(\b[a-zA-Z-]+(?=\s*=|\s*:))/g;
        let out = '';
        let last = 0;
        let m;
        while ((m = re.exec(code)) !== null) {
            if (m.index > last) out += escapeHtml(code.slice(last, m.index));
            if (m[1]) out += `<span class="tok-com">${escapeHtml(m[1])}</span>`;
            else if (m[2]) out += `<span class="tok-str">${escapeHtml(m[2])}</span>`;
            else if (m[3]) out += `<span class="tok-kw">${escapeHtml(m[3])}</span>`;
            else if (m[4]) out += `<span class="tok-num">${escapeHtml(m[4])}</span>`;
            else if (m[5]) out += `<span class="tok-type">${escapeHtml(m[5])}</span>`;
            last = re.lastIndex;
        }
        if (last < code.length) out += escapeHtml(code.slice(last));
        return out;
    }

    const spec = CODE_LANG_SPECS[effective] || CODE_LANG_SPECS.js;
    const re = new RegExp(spec.regex.source, spec.regex.flags);
    let out = '';
    let last = 0;
    let m;
    while ((m = re.exec(code)) !== null) {
        if (m.index > last) out += escapeHtml(code.slice(last, m.index));
        const full = m[0];
        if (m[1]) {
            out += `<span class="tok-com">${escapeHtml(full)}</span>`;
        } else if (m[2]) {
            out += `<span class="tok-str">${escapeHtml(full)}</span>`;
        } else if (m[3] && (effective === 'c' || effective === 'python' || effective === 'java' || effective === 'bash')) {
            out += `<span class="tok-meta">${escapeHtml(full)}</span>`;
        } else if ((effective === 'c' || effective === 'python' || effective === 'java' || effective === 'bash') && m[4]) {
            out += `<span class="tok-num">${escapeHtml(full)}</span>`;
        } else if ((effective === 'js' || effective === 'sql') && m[3]) {
            out += `<span class="tok-num">${escapeHtml(full)}</span>`;
        } else {
            const word = spec.caseInsensitive ? full.toUpperCase() : full;
            if (spec.keywords.has(word)) {
                out += `<span class="tok-kw">${escapeHtml(full)}</span>`;
            } else if (spec.types.has(word)) {
                out += `<span class="tok-type">${escapeHtml(full)}</span>`;
            } else if (/^\s*\(/.test(code.slice(re.lastIndex))) {
                out += `<span class="tok-fn">${escapeHtml(full)}</span>`;
            } else {
                out += escapeHtml(full);
            }
        }
        last = re.lastIndex;
    }
    if (last < code.length) out += escapeHtml(code.slice(last));
    return out;
}

function extractCodeFromDomNode(node) {
    if (!node) return 0;
    if (node.nodeType === Node.TEXT_NODE) {
        return node.nodeValue.replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ').length;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return 0;
    if (node.tagName === 'BR') return node.hasAttribute('data-sentinel') ? 0 : 1;
    let len = 0;
    for (let i = 0; i < node.childNodes.length; i++) {
        len += extractCodeFromDomNode(node.childNodes[i]);
    }
    return len;
}

function extractCodeFromDom(el) {
    if (!el) return '';
    let out = '';
    const children = Array.from(el.childNodes);
    children.forEach((node, idx) => {
        if (node.nodeType === Node.TEXT_NODE) {
            out += node.nodeValue.replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ');
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        const tag = node.tagName;
        if (tag === 'BR') {
            if (!node.hasAttribute('data-sentinel')) {
                out += '\n';
            }
            return;
        }
        if (tag === 'DIV' || tag === 'P' || tag === 'LI') {
            if (idx > 0 && !out.endsWith('\n')) {
                out += '\n';
            } else if (idx > 0 && children[idx - 1].nodeType === Node.ELEMENT_NODE && ['DIV', 'P', 'LI'].includes(children[idx - 1].tagName)) {
                out += '\n';
            }
            const textInside = node.textContent || '';
            const onlyPlaceholderBr = !textInside && node.querySelectorAll('br').length <= 1;
            if (!onlyPlaceholderBr) {
                out += extractCodeFromDom(node);
            }
            return;
        }
        out += extractCodeFromDom(node);
    });
    return out;
}

function getCodeSelectionOffsets(el) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return { start: 0, end: 0, inEl: false };
    const range = sel.getRangeAt(0);
    if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) {
        return { start: 0, end: 0, inEl: false };
    }

    function pointToOffset(container, offset) {
        let total = 0;
        let found = false;
        function walk(node) {
            if (found) return;
            if (node === container) {
                if (node.nodeType === Node.TEXT_NODE) {
                    total += Math.min(offset, node.nodeValue.length);
                } else {
                    for (let i = 0; i < Math.min(offset, node.childNodes.length); i++) {
                        total += extractCodeFromDomNode(node.childNodes[i]);
                    }
                }
                found = true;
                return;
            }
            if (node.nodeType === Node.TEXT_NODE) {
                total += node.nodeValue.replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ').length;
            } else if (node.nodeType === Node.ELEMENT_NODE) {
                if (node.tagName === 'BR') {
                    if (!node.hasAttribute('data-sentinel')) total += 1;
                } else {
                    for (let i = 0; i < node.childNodes.length; i++) {
                        walk(node.childNodes[i]);
                        if (found) return;
                    }
                }
            }
        }
        walk(el);
        return total;
    }

    const start = pointToOffset(range.startContainer, range.startOffset);
    const end = pointToOffset(range.endContainer, range.endOffset);
    return { start: Math.min(start, end), end: Math.max(start, end), inEl: true };
}

function setCaretOffsetInCode(el, targetOffset) {
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    if (!sel) return;
    let currentOffset = 0;
    let foundNode = null;
    let nodeOffset = 0;

    function traverse(node) {
        if (foundNode) return;
        if (node.nodeType === Node.TEXT_NODE) {
            const len = node.nodeValue.length;
            if (currentOffset + len >= targetOffset) {
                foundNode = node;
                nodeOffset = targetOffset - currentOffset;
                return;
            }
            currentOffset += len;
        } else if (node.nodeType === Node.ELEMENT_NODE) {
            if (node.tagName === 'BR') {
                if (!node.hasAttribute('data-sentinel')) currentOffset += 1;
                return;
            }
            for (let i = 0; i < node.childNodes.length; i++) {
                traverse(node.childNodes[i]);
                if (foundNode) return;
            }
        }
    }

    traverse(el);
    const range = document.createRange();
    if (foundNode) {
        range.setStart(foundNode, Math.min(nodeOffset, foundNode.nodeValue.length));
        range.collapse(true);
    } else {
        const sentinel = el.querySelector('br[data-sentinel="1"]');
        if (sentinel) {
            range.setStartBefore(sentinel);
        } else {
            range.selectNodeContents(el);
            range.collapse(false);
        }
    }
    sel.removeAllRanges();
    sel.addRange(range);
}

function updateCodeLineNumbers(wrapper, contentEl, rawCodeOverride = null) {
    if (!wrapper) return;
    const numsEl = wrapper.querySelector('.code-line-numbers');
    if (!numsEl) return;
    const raw = rawCodeOverride !== null ? rawCodeOverride : extractCodeFromDom(contentEl);
    const lineCount = Math.max(1, String(raw || '').split('\n').length);
    const lines = [];
    for (let i = 1; i <= lineCount; i++) lines.push(i);
    numsEl.textContent = lines.join('\n');

    const badge = wrapper.querySelector('.code-detected-badge');
    const langSel = wrapper.getAttribute('data-lang') || 'auto';
    if (badge) {
        if (langSel === 'auto' && raw.trim()) {
            const detected = detectCodeLanguage(raw);
            if (detected !== 'text') {
                badge.textContent = CODE_LANG_LABELS[detected] || detected;
                badge.style.display = 'inline-block';
            } else {
                badge.style.display = 'none';
            }
        } else {
            badge.style.display = 'none';
        }
    }
}

function applyRawCodeAndHighlight(wrapper, contentEl, rawCode, restoreCaret = false, explicitCaretOffset = null) {
    if (!wrapper || !contentEl) return;
    const clean = String(rawCode || '').replace(/\r\n?/g, '\n');
    const lang = wrapper.getAttribute('data-lang') || 'auto';
    const wasFocused = document.activeElement === contentEl;
    let caretOffset = explicitCaretOffset;
    if (caretOffset === null && restoreCaret && wasFocused) {
        const offsets = getCodeSelectionOffsets(contentEl);
        if (offsets.inEl) caretOffset = offsets.start;
    }

    if (clean === '') {
        contentEl.innerHTML = '';
    } else {
        let html = highlightCodeSyntax(clean, lang);
        if (clean.endsWith('\n')) {
            html += '<br data-sentinel="1">';
        }
        contentEl.innerHTML = html;
    }

    updateCodeLineNumbers(wrapper, contentEl, clean);

    if (restoreCaret && (wasFocused || explicitCaretOffset !== null) && caretOffset !== null) {
        setCaretOffsetInCode(contentEl, Math.min(caretOffset, clean.length));
    }
}

const codeHighlightTimers = new WeakMap();
function scheduleCodeBlockHighlight(wrapper, contentEl) {
    if (!wrapper || !contentEl) return;
    const prevTimer = codeHighlightTimers.get(contentEl);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
        codeHighlightTimers.delete(contentEl);
        if (contentEl.getAttribute('data-type') !== 'code') return;
        if (contentEl.dataset.composing === '1') return;
        const raw = extractCodeFromDom(contentEl);
        applyRawCodeAndHighlight(wrapper, contentEl, raw, document.activeElement === contentEl);
    }, 350);
    codeHighlightTimers.set(contentEl, timer);
}

function cleanupCodeBlockUI(wrapper, contentEl) {
    if (!wrapper || !contentEl) return;
    const shell = wrapper.querySelector('.code-block-shell');
    if (!shell) return;
    const prevTimer = codeHighlightTimers.get(contentEl);
    if (prevTimer) {
        clearTimeout(prevTimer);
        codeHighlightTimers.delete(contentEl);
    }
    const rawCode = extractCodeFromDom(contentEl);
    const prefixEl = wrapper.querySelector('.block-prefix');
    if (prefixEl && prefixEl.parentNode === wrapper) {
        wrapper.insertBefore(contentEl, prefixEl.nextSibling);
    } else {
        wrapper.appendChild(contentEl);
    }
    shell.remove();
    wrapper.removeAttribute('data-lang');
    wrapper.removeAttribute('data-linenums');
    wrapper.removeAttribute('data-wrap');
    contentEl.removeAttribute('spellcheck');
    contentEl.removeAttribute('autocomplete');
    contentEl.removeAttribute('autocorrect');
    contentEl.removeAttribute('autocapitalize');
    contentEl.innerHTML = escapeHtml(rawCode).replace(/\n/g, '<br>');
}

function convertCodeBlockToText(wrapper) {
    if (!wrapper) return;
    const contentEl = wrapper.querySelector('.block-content');
    if (!contentEl) return;
    EditorHistory.recordBeforeAction();
    const rawCode = extractCodeFromDom(contentEl);
    const indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
    const lines = rawCode.split('\n');

    cleanupCodeBlockUI(wrapper, contentEl);
    setBlockType(contentEl, 'text');
    contentEl.innerHTML = escapeHtml(lines[0] || '');

    let lastWrapper = wrapper;
    for (let i = 1; i < lines.length; i++) {
        const newWrapper = createBlockElement('text', escapeHtml(lines[i]), generateId(), indent);
        lastWrapper.parentNode.insertBefore(newWrapper, lastWrapper.nextSibling);
        lastWrapper = newWrapper;
    }

    updateNumberPrefixes();
    setCaretAtStart(contentEl);
    triggerSave();
    EditorHistory.updateLastSnapshot();
    showToast('📝 Đã chuyển khối Code thành văn bản thường');
}

function setupCodeBlockUI(wrapper, contentEl, initialContent = '', blockMeta = null) {
    if (!wrapper || !contentEl) return;

    let rawCode = '';
    if (blockMeta && typeof blockMeta.rawCode === 'string') {
        rawCode = blockMeta.rawCode;
    } else if (typeof initialContent === 'string' && initialContent !== '') {
        rawCode = decodeHtmlEntities(initialContent);
    } else {
        rawCode = extractCodeFromDom(contentEl);
    }
    rawCode = rawCode.replace(/\r\n?/g, '\n');

    const codeLang = normalizeCodeLang((blockMeta && blockMeta.codeLang) || wrapper.getAttribute('data-lang') || 'auto');
    const showLineNums = (blockMeta && blockMeta.lineNumbers !== undefined)
        ? !!blockMeta.lineNumbers
        : (wrapper.getAttribute('data-linenums') !== 'false');
    const wrapLines = (blockMeta && blockMeta.wordWrap !== undefined)
        ? !!blockMeta.wordWrap
        : (wrapper.getAttribute('data-wrap') === 'true');

    wrapper.setAttribute('data-lang', codeLang);
    wrapper.setAttribute('data-linenums', showLineNums ? 'true' : 'false');
    wrapper.setAttribute('data-wrap', wrapLines ? 'true' : 'false');

    let shell = wrapper.querySelector('.code-block-shell');
    if (!shell) {
        shell = document.createElement('div');
        shell.className = 'code-block-shell';
        shell.setAttribute('data-linenums', showLineNums ? 'true' : 'false');
        shell.innerHTML = `
            <div class="code-block-header" contenteditable="false">
                <div class="code-header-left">
                    <span class="code-window-dots" aria-hidden="true">
                        <span class="code-dot red"></span>
                        <span class="code-dot yellow"></span>
                        <span class="code-dot green"></span>
                    </span>
                    <select class="code-lang-select" title="Chọn ngôn ngữ lập trình">
                        <option value="auto">Auto (Tự nhận diện)</option>
                        <option value="c">C / C++</option>
                        <option value="python">Python</option>
                        <option value="js">JavaScript / TS</option>
                        <option value="html">HTML / CSS</option>
                        <option value="sql">SQL</option>
                        <option value="java">Java / C#</option>
                        <option value="bash">Bash / Shell</option>
                        <option value="json">JSON</option>
                        <option value="text">Plain Text</option>
                    </select>
                    <span class="code-detected-badge" style="display:none;"></span>
                </div>
                <div class="code-header-actions">
                    <button type="button" class="code-action-btn" data-action="toggle-linenums" title="Bật/tắt đánh số dòng">
                        <i class="ri-list-ordered"></i> <span class="code-btn-label"># Dòng</span>
                    </button>
                    <button type="button" class="code-action-btn" data-action="toggle-wrap" title="Bật/tắt ngắt dòng tự động (Word Wrap)">
                        <i class="ri-text-wrap"></i> <span class="code-btn-label">Wrap</span>
                    </button>
                    <button type="button" class="code-action-btn" data-action="to-text" title="Chuyển khối code về dạng văn bản thường">
                        <i class="ri-file-text-line"></i> <span class="code-btn-label">Text</span>
                    </button>
                    <button type="button" class="code-action-btn" data-action="insert-line-below" title="Thêm dòng văn bản bên dưới khối code (Phím tắt: Shift+Enter hoặc Ctrl+Enter)">
                        <i class="ri-corner-down-left-line"></i> <span class="code-btn-label">+ Dòng dưới</span>
                    </button>
                    <button type="button" class="code-action-btn" data-action="copy" title="Sao chép toàn bộ code">
                        <i class="ri-file-copy-line"></i> <span class="code-btn-label">Copy code</span>
                    </button>
                </div>
            </div>
            <div class="code-body-wrap">
                <div class="code-line-numbers" contenteditable="false" aria-hidden="true">1</div>
            </div>
        `;
        const bodyWrap = shell.querySelector('.code-body-wrap');
        wrapper.appendChild(shell);
        bodyWrap.appendChild(contentEl);

        const langSelect = shell.querySelector('.code-lang-select');
        const lineBtn = shell.querySelector('[data-action="toggle-linenums"]');
        const wrapBtn = shell.querySelector('[data-action="toggle-wrap"]');
        const toTextBtn = shell.querySelector('[data-action="to-text"]');
        const copyBtn = shell.querySelector('[data-action="copy"]');
        const insertLineBtn = shell.querySelector('[data-action="insert-line-below"]');

        if (insertLineBtn) {
            insertLineBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
                const newWrapper = createBlockElement('text', '', generateId(), indent);
                wrapper.parentNode.insertBefore(newWrapper, wrapper.nextSibling);
                const newContent = newWrapper.querySelector('.block-content');
                if (newContent) setCaretAtStart(newContent);
                triggerSave();
            });
        }

        langSelect.addEventListener('change', (e) => {
            e.stopPropagation();
            const newLang = normalizeCodeLang(langSelect.value);
            wrapper.setAttribute('data-lang', newLang);
            const curRaw = extractCodeFromDom(contentEl);
            applyRawCodeAndHighlight(wrapper, contentEl, curRaw, false);
            triggerSave();
        });

        lineBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const nextVal = wrapper.getAttribute('data-linenums') === 'false';
            wrapper.setAttribute('data-linenums', nextVal ? 'true' : 'false');
            shell.setAttribute('data-linenums', nextVal ? 'true' : 'false');
            lineBtn.classList.toggle('active', nextVal);
            triggerSave();
        });

        wrapBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const nextVal = wrapper.getAttribute('data-wrap') !== 'true';
            wrapper.setAttribute('data-wrap', nextVal ? 'true' : 'false');
            bodyWrap.classList.toggle('is-wrapped', nextVal);
            wrapBtn.classList.toggle('active', nextVal);
            triggerSave();
        });

        toTextBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            convertCodeBlockToText(wrapper);
        });

        copyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const curRaw = extractCodeFromDom(contentEl);
            if (navigator.clipboard) {
                navigator.clipboard.writeText(curRaw).then(() => {
                    copyBtn.innerHTML = '<i class="ri-check-line"></i> <span class="code-btn-label">Đã chép</span>';
                    showToast('📋 Đã sao chép code vào clipboard!');
                    setTimeout(() => {
                        if (copyBtn.isConnected) {
                            copyBtn.innerHTML = '<i class="ri-file-copy-line"></i> <span class="code-btn-label">Copy code</span>';
                        }
                    }, 1600);
                }).catch(() => showToast('Không thể sao chép vào clipboard.'));
            }
        });
    }

    const bodyWrap = shell.querySelector('.code-body-wrap');
    const langSelect = shell.querySelector('.code-lang-select');
    const lineBtn = shell.querySelector('[data-action="toggle-linenums"]');
    const wrapBtn = shell.querySelector('[data-action="toggle-wrap"]');

    shell.setAttribute('data-linenums', showLineNums ? 'true' : 'false');
    if (bodyWrap) bodyWrap.classList.toggle('is-wrapped', wrapLines);
    if (langSelect) langSelect.value = codeLang;
    if (lineBtn) lineBtn.classList.toggle('active', showLineNums);
    if (wrapBtn) wrapBtn.classList.toggle('active', wrapLines);

    contentEl.spellcheck = false;
    contentEl.setAttribute('autocomplete', 'off');
    contentEl.setAttribute('autocorrect', 'off');
    contentEl.setAttribute('autocapitalize', 'off');

    if (!contentEl.dataset.codeListenersBound) {
        contentEl.dataset.codeListenersBound = '1';
        contentEl.addEventListener('compositionstart', () => {
            contentEl.dataset.composing = '1';
        });
        contentEl.addEventListener('compositionend', () => {
            contentEl.dataset.composing = '0';
            if (contentEl.getAttribute('data-type') === 'code') {
                const w = contentEl.closest('.block-wrapper');
                scheduleCodeBlockHighlight(w, contentEl);
            }
        });
        contentEl.addEventListener('blur', () => {
            if (contentEl.getAttribute('data-type') === 'code') {
                const w = contentEl.closest('.block-wrapper');
                const raw = extractCodeFromDom(contentEl);
                applyRawCodeAndHighlight(w, contentEl, raw, false);
            }
        });
    }

    applyRawCodeAndHighlight(wrapper, contentEl, rawCode, false);
}

function isLikelyCodeSnippet(rawText, rawHtml = '') {
    const text = String(rawText || '').replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ');
    const trimmed = text.trim();
    if (!trimmed) return false;

    // Kiểm tra xem có phải 1 khối fenced code ```...``` duy nhất không
    if (trimmed.startsWith('```') && trimmed.endsWith('```') && trimmed.length > 6) {
        const inner = trimmed.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '');
        if (!inner.includes('\n```')) return true;
    }

    // Nếu HTML có <pre> mà không trộn lẫn nhiều thẻ văn bản bên ngoài
    if (rawHtml && /<pre[\s>]/i.test(rawHtml)) {
        try {
            const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
            const preCount = doc.querySelectorAll('pre').length;
            const outsideBlocks = Array.from(doc.body.querySelectorAll('p, h1, h2, h3, h4, li'))
                .filter(el => !el.closest('pre') && (el.textContent || '').trim().length > 0);
            if (preCount === 1 && outsideBlocks.length === 0) return true;
        } catch (e) {}
    }

    // Nếu HTML có danh sách bullet/numbered (<ul>, <ol>, <li>) ngoài <pre> -> đây là ghi chú/tài liệu, không phải Code Block
    if (rawHtml && /<(?:ul|ol|li)\b/i.test(rawHtml)) {
        try {
            const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
            const hasListOutsidePre = Array.from(doc.querySelectorAll('ul, ol, li')).some(el => !el.closest('pre'));
            if (hasListOutsidePre) return false;
        } catch (e) {}
    }

    const lines = trimmed.split('\n');
    const nonEmptyLines = lines.filter(l => l.trim().length > 0);
    if (nonEmptyLines.length === 0) return false;

    // Không nhận nhầm công thức toán LaTeX hoặc bảng Markdown/TSV là code
    if ((trimmed.startsWith('$$') && trimmed.endsWith('$$')) || (trimmed.startsWith('\\[') && trimmed.endsWith('\\]'))) {
        return false;
    }
    if (nonEmptyLines.length >= 2 && nonEmptyLines.every(l => l.trim().startsWith('|') && l.trim().endsWith('|'))) {
        return false;
    }

    // Nếu có các dòng danh sách Markdown (- , * , • , 1. ) hoặc nhiều dòng văn xuôi tiếng Việt có dấu ngoài comment/string -> là văn bản tech note
    const hasBulletOrHeading = nonEmptyLines.some(l => /^\s*(?:[-*•]|\d+[.)]|#{1,3})\s+/.test(l));
    if (hasBulletOrHeading) {
        return false;
    }
    const vnProseLines = nonEmptyLines.filter(l => {
        const stripped = l.replace(/\/\/.*$|#.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"])*"|'(?:\\.|[^'])*'/g, '');
        return /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(stripped);
    }).length;
    if (vnProseLines >= Math.max(1, Math.ceil(nonEmptyLines.length * 0.35))) {
        return false;
    }

    let score = 0;

    // HTML từ VS Code / IDE thường có font monospace
    if (rawHtml && /(?:Consolas|Fira Code|JetBrains Mono|Source Code Pro|Menlo|Monaco|Courier New|monospace)/i.test(rawHtml) && nonEmptyLines.length >= 2) {
        score += 1;
    }

    // JSON hợp lệ nhiều dòng hoặc object/array
    if (((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) && trimmed.includes(':')) {
        try {
            JSON.parse(trimmed);
            return true;
        } catch (e) {}
    }

    // Các dấu hiệu mạnh của ngôn ngữ lập trình
    if (/^\s*#\s*(?:include|define|ifdef|ifndef|pragma)\b/m.test(trimmed)) score += 3;
    if (/^\s*<!DOCTYPE\s+html/im.test(trimmed) || (/<[a-zA-Z][\w-]*(?:\s+[^>]*)?>[\s\S]*<\/[a-zA-Z][\w-]*>/.test(trimmed) && nonEmptyLines.length >= 2)) score += 2;
    if (/\b(?:def\s+\w+\s*\([^)]*\)\s*:|if\s+__name__\s*==\s*['"]__main__['"]|from\s+\w+\s+import\s+\w+)/.test(trimmed)) score += 3;
    if (/\b(?:function\s+\w*\s*\([^)]*\)\s*\{|console\.(?:log|error|warn)\s*\(|document\.(?:getElementById|querySelector))/.test(trimmed) || /=>\s*\{/.test(trimmed)) score += 2;
    if (/\b(?:int|void|char|float|double|struct|typedef|uint(?:8|16|32|64)_t)\s+\w+\s*(?:\([^)]*\)\s*\{?|;|=)/.test(trimmed)) score += 2;
    if (/\b(?:printf|scanf|malloc|sizeof)\s*\(|\bcout\s*<<|\bcin\s*>>|\bstd::/.test(trimmed)) score += 2;
    if (/\b(?:public\s+(?:static\s+)?(?:class|void|int|String)|System\.out\.print|Console\.WriteLine)\b/.test(trimmed)) score += 2;
    if (/\b(?:SELECT\s+[\s\S]+?\s+FROM|INSERT\s+INTO\s+\w+|CREATE\s+TABLE\s+\w+)\b/i.test(trimmed)) score += 2;

    // Dấu hiệu trung bình
    const codeEndingLines = nonEmptyLines.filter(l => /[;{}]\s*$/.test(l.trim())).length;
    if (codeEndingLines >= 2) score += 2;
    else if (codeEndingLines === 1 && nonEmptyLines.length <= 2 && /[;{}]/.test(trimmed)) score += 1;

    if (/\b(?:const|let|var|return|import|export|async|await|switch|elif|lambda)\b/.test(trimmed) && /[=({]/.test(trimmed)) score += 1;
    if (/\bprint\s*\(/.test(trimmed) && nonEmptyLines.some(l => /=/.test(l))) score += 1;
    if (/(?:===|!==|->|::|&&|\|\||<<|>>)/.test(trimmed)) score += 1;
    if (/^\s*(?:\/\/|\/\*|\*\/)/m.test(trimmed)) score += 1;

    // Giảm điểm nếu giống danh sách Markdown hoặc tiêu đề văn bản
    const mdListLines = nonEmptyLines.filter(l => /^(?:[-*•]|\d+[.)]|#{1,3}\s)/.test(l.trim())).length;
    if (mdListLines >= Math.ceil(nonEmptyLines.length * 0.6) && codeEndingLines === 0) {
        score -= 2;
    }

    return score >= 2;
}

function unwrapFencedCodeIfSingle(text) {
    const trimmed = String(text || '').trim();
    const m = trimmed.match(/^```([a-zA-Z0-9_+#-]*)\s*\n?([\s\S]*?)\n?```$/);
    if (m && !m[2].includes('\n```')) {
        return { code: m[2].replace(/\r\n?/g, '\n'), lang: normalizeCodeLang(m[1]) };
    }
    return { code: String(text || '').replace(/\r\n?/g, '\n'), lang: 'auto' };
}

let pasteOptionPillTimer = null;
let currentPasteContext = null;

function hidePasteOptionPill() {
    clearTimeout(pasteOptionPillTimer);
    pasteOptionPillTimer = null;
    currentPasteContext = null;
    const pill = document.getElementById('paste-option-pill');
    if (pill) pill.style.display = 'none';
}

function showPasteOptionPill(context) {
    let pill = document.getElementById('paste-option-pill');
    if (!pill) {
        pill = document.createElement('div');
        pill.id = 'paste-option-pill';
        pill.className = 'paste-option-pill';
        document.body.appendChild(pill);
    }
    currentPasteContext = context;
    const isCodeMode = context.mode === 'code';
    const labelText = isCodeMode ? '💻 Đã dán dạng Khối Code' : '📝 Đã dán dạng Văn bản';
    const btnText = isCodeMode ? '📝 Hiện dạng Text thường' : '💻 Hiện dạng Khối Code';

    pill.innerHTML = `
        <span class="paste-pill-label">${labelText}</span>
        <button type="button" class="paste-pill-switch-btn">${btnText}</button>
        <button type="button" class="paste-pill-close-btn" title="Đóng"><i class="ri-close-line"></i></button>
    `;
    pill.style.display = 'flex';

    pill.querySelector('.paste-pill-switch-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        toggleLastPasteFormat();
    });
    pill.querySelector('.paste-pill-close-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        hidePasteOptionPill();
    });

    pill.onmouseenter = () => clearTimeout(pasteOptionPillTimer);
    pill.onmouseleave = () => {
        clearTimeout(pasteOptionPillTimer);
        pasteOptionPillTimer = setTimeout(hidePasteOptionPill, 6000);
    };

    clearTimeout(pasteOptionPillTimer);
    pasteOptionPillTimer = setTimeout(hidePasteOptionPill, 10000);
}

function toggleLastPasteFormat() {
    if (!currentPasteContext || !elements.blockEditor) return;
    const ctx = currentPasteContext;
    const aliveWrappers = (ctx.wrappers || []).filter(w => w && w.isConnected && elements.blockEditor.contains(w));
    if (!aliveWrappers.length) {
        hidePasteOptionPill();
        return;
    }

    EditorHistory.recordBeforeAction();
    const baseIndent = ctx.indent || 0;

    if (ctx.mode === 'code') {
        // Chuyển 1 khối code thành các dòng văn bản thường
        const codeWrapper = aliveWrappers[0];
        const contentEl = codeWrapper.querySelector('.block-content');
        const raw = ctx.rawText !== undefined ? ctx.rawText : (contentEl ? extractCodeFromDom(contentEl) : '');
        const lines = String(raw || '').replace(/\r\n?/g, '\n').split('\n');

        cleanupCodeBlockUI(codeWrapper, contentEl);
        setBlockType(contentEl, 'text');
        contentEl.innerHTML = escapeHtml(lines[0] || '');

        const newWrappers = [codeWrapper];
        let last = codeWrapper;
        for (let i = 1; i < lines.length; i++) {
            const nw = createBlockElement('text', escapeHtml(lines[i]), generateId(), baseIndent);
            last.parentNode.insertBefore(nw, last.nextSibling);
            newWrappers.push(nw);
            last = nw;
        }
        updateNumberPrefixes();
        triggerSave();
        EditorHistory.updateLastSnapshot();
        showPasteOptionPill({ mode: 'text', wrappers: newWrappers, rawText: raw, indent: baseIndent, lang: ctx.lang });
        showToast('📝 Đã chuyển sang dạng Text thường');
    } else {
        // Gom các dòng vừa dán thành 1 khối Code chuẩn IDE
        const firstWrapper = aliveWrappers[0];
        const firstContent = firstWrapper.querySelector('.block-content');
        const raw = ctx.rawText !== undefined ? ctx.rawText : aliveWrappers.map(w => extractBlockPlainText(w)).join('\n');
        aliveWrappers.slice(1).forEach(w => w.remove());

        setBlockType(firstContent, 'code', '', { rawCode: raw, codeLang: ctx.lang || 'auto' });
        updateNumberPrefixes();
        triggerSave();
        EditorHistory.updateLastSnapshot();
        showPasteOptionPill({ mode: 'code', wrappers: [firstWrapper], rawText: raw, indent: baseIndent, lang: ctx.lang });
        showToast('💻 Đã chuyển sang dạng Khối Code!');
    }
}

function extractBlockPlainText(wrapper) {
    if (!wrapper) return '';
    const type = wrapper.getAttribute('data-type') || 'text';
    const contentEl = wrapper.querySelector('.block-content');
    if (!contentEl) return '';
    if (type === 'code') return extractCodeFromDom(contentEl);
    if (type === 'math') return contentEl.dataset.latex || '';
    if (type === 'embed') {
        try {
            const d = JSON.parse(contentEl.dataset.embedData || '{}');
            return `[Sơ đồ: ${d.title || 'Embed Widget'}]`;
        } catch(e) { return '[Sơ đồ HTML tương tác]'; }
    }
    if (type === 'divider') return '---';
    const raw = extractCodeFromDom(contentEl);
    return raw.replace(/\n+$/, '');
}

function mergeWrappersIntoCodeBlock(wrappers) {
    if (!wrappers || !wrappers.length) return;
    const valid = wrappers.filter(w => w && w.isConnected && w.getAttribute('data-type') !== 'table');
    if (!valid.length) return;

    EditorHistory.recordBeforeAction();
    const first = valid[0];
    const firstContent = first.querySelector('.block-content');
    if (!firstContent) return;

    const combinedCode = valid.map(w => extractBlockPlainText(w)).join('\n');
    valid.slice(1).forEach(w => w.remove());
    clearBlockSelection();

    setBlockType(firstContent, 'code', '', { rawCode: combinedCode, codeLang: 'auto' });
    updateBlockTypeBadge('code');
    updateNumberPrefixes();
    triggerSave();
    EditorHistory.updateLastSnapshot();

    const toolbar = document.getElementById('floating-toolbar');
    if (toolbar) toolbar.style.display = 'none';
    firstContent.focus();
    showToast('💻 Đã chuyển thành Khối Code!');
}

function findMathReplaceTarget(mathEl) {
    if (!mathEl) return mathEl;
    const katexRoot = mathEl.closest('.katex-display, .katex, .mwe-math-element');
    if (katexRoot) return katexRoot;

    const mathWrap = mathEl.closest('.katex-mathml') ||
        (mathEl.parentElement && mathEl.parentElement.tagName === 'SPAN' && mathEl.parentElement.children.length === 1 ? mathEl.parentElement : mathEl);

    const isVisualDupSibling = (sib) => {
        if (!sib || sib.nodeType !== 1) return false;
        const cls = typeof sib.className === 'string' ? sib.className : '';
        return /\bkatex-html\b/.test(cls) || sib.getAttribute('aria-hidden') === 'true';
    };

    if (isVisualDupSibling(mathWrap.nextElementSibling)) {
        mathWrap.nextElementSibling.remove();
    }
    if (isVisualDupSibling(mathWrap.previousElementSibling)) {
        mathWrap.previousElementSibling.remove();
    }
    return mathWrap;
}

function cleanPastedTableCellHtml(cellEl) {
    if (!cellEl) return '';
    const doc = cellEl.ownerDocument || document;
    const clone = cellEl.cloneNode(true);
    clone.querySelectorAll('script, style, iframe, button, svg').forEach(el => {
        if (!el.closest('.katex, math, .mwe-math-element, [data-latex]')) el.remove();
    });

    clone.querySelectorAll('.katex-display, .katex, math, .mwe-math-element, [data-latex]').forEach(mathEl => {
        if (!mathEl.isConnected) return;
        const ann = mathEl.querySelector('annotation[encoding*="tex"]') || mathEl.querySelector('annotation');
        let tex = '';
        if (mathEl.getAttribute('data-latex')) {
            tex = mathEl.getAttribute('data-latex');
        } else if (ann) {
            tex = ann.textContent || '';
        } else if (mathEl.getAttribute('alt')) {
            tex = mathEl.getAttribute('alt');
        } else if (mathEl.dataset && mathEl.dataset.tex) {
            tex = mathEl.dataset.tex;
        }
        tex = (tex || '').trim();
        if (!tex) return;
        const cleanTex = typeof sanitizeLatexForKatex === 'function' ? sanitizeLatexForKatex(tex) : tex;
        const span = doc.createElement('span');
        span.setAttribute('contenteditable', 'false');
        span.setAttribute('data-latex', cleanTex);
        if (typeof window !== 'undefined' && typeof window.katex !== 'undefined') {
            try {
                span.className = 'inline-math';
                span.innerHTML = window.katex.renderToString(cleanTex, {
                    displayMode: false,
                    throwOnError: false,
                    trust: true,
                    output: 'html'
                });
            } catch (e) {
                span.className = 'inline-math inline-math-fallback';
                span.textContent = cleanTex;
            }
        } else {
            span.className = 'inline-math inline-math-fallback';
            span.textContent = cleanTex;
        }
        const replaceTarget = findMathReplaceTarget(mathEl);
        if (replaceTarget && replaceTarget.isConnected) {
            replaceTarget.replaceWith(span);
        }
    });

    clone.querySelectorAll('code').forEach(c => {
        if (c.closest('.inline-math')) return;
        const codeTxt = (c.textContent || '').trim();
        const codeEl = doc.createElement('code');
        codeEl.className = 'inline-code tech-pill-amber';
        codeEl.textContent = codeTxt;
        c.replaceWith(codeEl);
    });

    clone.querySelectorAll('*').forEach(el => {
        if (el.closest('.inline-math, .inline-code')) return;
        el.removeAttribute('style');
        el.removeAttribute('class');
    });

    if (!clone.querySelector('.inline-math, .inline-code')) {
        const rawTxt = (clone.textContent || '').trim();
        if (/`[^`\n]+`|\*\*[^*]+\*\*|\\\([^\n]+?\\\)|(^|[^\\$])\$(?!\$)([^$\n]+?)\$/.test(rawTxt)) {
            return formatInlineMarkdown(rawTxt);
        }
    }

    if (clone.children.length === 1 && clone.firstElementChild.tagName === 'P') {
        return clone.firstElementChild.innerHTML.trim();
    }
    return clone.innerHTML.trim();
}

function preprocessClipboardHtml(html) {
    if (!html) return '';
    try {
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, 'text/html');
        if (!doc.body) return '';

        const LANG_LABEL_RE = /^(?:text|plaintext|txt|c|cpp|c\+\+|h|py|python|js|javascript|ts|typescript|html|css|scss|json|sql|bash|sh|shell|powershell|ps1|java|cs|csharp|yaml|yml|xml|md|markdown)$/i;

        function extractLangFromHeader(el) {
            if (!el || el.nodeType !== 1) return null;
            const clone = el.cloneNode(true);
            clone.querySelectorAll('button, svg').forEach(x => x.remove());
            const txt = (clone.textContent || '').replace(/[\r\n\u00A0]+/g, ' ').trim();
            if (txt && LANG_LABEL_RE.test(txt)) {
                return txt.toLowerCase();
            }
            if (el.querySelector('button') && txt.length <= 24) {
                const tok = txt.split(/\s+/)[0] || '';
                if (LANG_LABEL_RE.test(tok)) return tok.toLowerCase();
            }
            return null;
        }

        function extractPreLines(rootEl) {
            const clone = rootEl.cloneNode(true);
            clone.querySelectorAll('button, svg, .copy-btn, .line-number, .line-numbers, .gutter').forEach(el => el.remove());
            clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
            function walk(node) {
                if (!node) return '';
                if (node.nodeType === 3) return node.nodeValue || '';
                if (node.nodeType !== 1) return '';
                const tag = node.tagName;
                const cls = typeof node.className === 'string' ? node.className : '';
                const isLineEl = ['DIV', 'P', 'LI', 'TR'].includes(tag) ||
                    (tag === 'SPAN' && /(?:^|\s)(?:line|code-line|shiki-line|hljs-ln-line|view-line)(?:\s|$)/i.test(cls));
                let buf = '';
                Array.from(node.childNodes).forEach(ch => {
                    buf += walk(ch);
                });
                if (isLineEl) {
                    return buf.endsWith('\n') ? buf : (buf + '\n');
                }
                return buf;
            }
            return walk(clone)
                .replace(/\r\n?/g, '\n')
                .replace(/\u00A0/g, ' ')
                .replace(/^\n+|\n+$/g, '');
        }

        // 1. Bảo toàn khối <pre> (Antigravity, ChatGPT, Claude, Shiki, GitHub...) thành fenced code block
        doc.querySelectorAll('pre').forEach(pre => {
            const codeEl = pre.querySelector('code');
            const cls = ((pre.className || '') + ' ' + (codeEl ? (codeEl.className || '') : '')).toLowerCase();
            const langMatch = cls.match(/(?:language-|lang-)([a-z0-9_+#-]+)/);
            let lang = langMatch ? langMatch[1] : '';

            // Xóa header bar nằm ngay trước <pre> (nếu có)
            const prev = pre.previousElementSibling;
            if (prev) {
                const headerLang = extractLangFromHeader(prev);
                if (headerLang) {
                    if (!lang) lang = headerLang;
                    prev.remove();
                }
            }

            let sourceEl = (codeEl && (codeEl.textContent || '').trim()) ? codeEl : pre;
            if (sourceEl === pre) {
                const firstChild = pre.firstElementChild;
                if (firstChild && ['DIV', 'HEADER', 'SPAN'].includes(firstChild.tagName)) {
                    const innerLang = extractLangFromHeader(firstChild);
                    if (innerLang) {
                        if (!lang) lang = innerLang;
                        firstChild.remove();
                    }
                }
            }

            const rawPre = extractPreLines(sourceEl);
            const span = doc.createElement('span');
            span.setAttribute('data-clip-raw', '1');
            span.textContent = `\n\`\`\`${lang}\n${rawPre}\n\`\`\`\n`;
            pre.replaceWith(span);
        });

        // 1.5 Bảo toàn <table> đúng vị trí trong tài liệu (giữ nguyên text/heading/list trước và sau bảng)
        doc.querySelectorAll('table').forEach(table => {
            if (!table.isConnected || table.closest('[data-clip-raw]')) return;
            const rows = [];
            table.querySelectorAll('tr').forEach(tr => {
                const rowCells = [];
                tr.querySelectorAll('th, td').forEach(td => {
                    rowCells.push(cleanPastedTableCellHtml(td));
                });
                if (rowCells.length > 0) rows.push(rowCells);
            });
            if (rows.length > 0) {
                const hasHeader = !!table.querySelector('thead, th') || rows.length > 1;
                const span = doc.createElement('span');
                span.setAttribute('data-clip-raw', '1');
                span.textContent = '\n@@SCHOOLDB_TABLE_JSON:' + JSON.stringify({
                    hasHeader: hasHeader,
                    isFullWidth: false,
                    tableWidth: 'max-content',
                    rows: rows
                }) + '@@\n';
                table.replaceWith(span);
            }
        });

        // 2. Chuyển các thẻ code inline thành dạng `code` (giữ nguyên khoảng trắng xung quanh)
        doc.querySelectorAll('code').forEach(c => {
            if (c.closest('[data-clip-raw]')) return;
            const codeText = c.textContent || '';
            if (codeText && !codeText.includes('\n')) {
                const span = doc.createElement('span');
                span.setAttribute('data-clip-raw', '1');
                span.textContent = '`' + codeText.trim() + '`';
                c.replaceWith(span);
            }
        });

        // 3. Bóc tách các công thức KaTeX / MathML / LaTeX từ Antigravity, ChatGPT, Claude, DeepSeek, Wikipedia
        doc.querySelectorAll('.katex-display, .katex, math, .mwe-math-element, [data-latex]').forEach(mathEl => {
            if (!mathEl.isConnected || mathEl.closest('[data-clip-raw]')) return;
            const ann = mathEl.querySelector('annotation[encoding*="tex"]') || mathEl.querySelector('annotation');
            let tex = '';
            if (mathEl.getAttribute('data-latex')) {
                tex = mathEl.getAttribute('data-latex');
            } else if (ann) {
                tex = ann.textContent || '';
            } else if (mathEl.getAttribute('alt')) {
                tex = mathEl.getAttribute('alt');
            } else if (mathEl.dataset && mathEl.dataset.tex) {
                tex = mathEl.dataset.tex;
            }
            if (tex) {
                tex = tex.trim();
                const isDisplay = mathEl.classList.contains('katex-display') ||
                                  mathEl.closest('.katex-display') ||
                                  mathEl.getAttribute('display') === 'block' ||
                                  tex.includes('\\begin{') || tex.includes('\\\\') || tex.length > 50;
                const span = doc.createElement('span');
                span.setAttribute('data-clip-raw', '1');
                span.textContent = isDisplay ? `\n\n$$${tex}$$\n\n` : `$${tex}$`;
                const replaceTarget = findMathReplaceTarget(mathEl);
                if (replaceTarget && replaceTarget.isConnected) {
                    replaceTarget.replaceWith(span);
                }
            }
        });

        function serializeClipboardNode(node, listDepth = 0, insideListItem = false) {
            if (!node) return '';
            if (node.nodeType === 3) {
                return node.nodeValue.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ');
            }
            if (node.nodeType !== 1) return '';
            if (node.hasAttribute('data-clip-raw')) {
                return node.textContent || '';
            }
            const tag = node.tagName;
            if (['SCRIPT', 'STYLE', 'META', 'LINK'].includes(tag)) return '';
            if (tag === 'BR') return '\n';

            if (tag === 'STRONG' || tag === 'B') {
                const rawInner = Array.from(node.childNodes).map(ch => serializeClipboardNode(ch, listDepth, insideListItem)).join('');
                const trimmed = rawInner.trim();
                if (!trimmed) return rawInner;
                // Nếu chỉ chứa duy nhất thẻ inline code `...` thì không bọc thêm **
                if (/^`[^`]+`$/.test(trimmed)) return rawInner;
                const leadSpace = /^\s/.test(rawInner) ? ' ' : '';
                const trailSpace = /\s$/.test(rawInner) ? ' ' : '';
                return `${leadSpace}**${trimmed}**${trailSpace}`;
            }

            if (tag === 'UL' || tag === 'OL') {
                const isOrdered = tag === 'OL';
                let out = '';
                let num = 1;
                Array.from(node.children).forEach(child => {
                    if (child.tagName === 'LI') {
                        const prefix = isOrdered ? `${num++}. ` : '- ';
                        const indentStr = '  '.repeat(listDepth);
                        let inlineBuf = '';
                        let nestedBuf = '';
                        Array.from(child.childNodes).forEach(liChild => {
                            if (liChild.nodeType === 1 && (liChild.tagName === 'UL' || liChild.tagName === 'OL')) {
                                nestedBuf += serializeClipboardNode(liChild, listDepth + 1, false);
                            } else {
                                const part = serializeClipboardNode(liChild, listDepth, true);
                                if (part) {
                                    if (inlineBuf && !inlineBuf.endsWith(' ') && !part.startsWith(' ')) {
                                        inlineBuf += ' ';
                                    }
                                    inlineBuf += part;
                                }
                            }
                        });
                        const cleanInline = inlineBuf.replace(/[ \t]+/g, ' ').trim();
                        if (cleanInline) {
                            out += `\n${indentStr}${prefix}${cleanInline}\n`;
                        }
                        if (nestedBuf) {
                            out += nestedBuf;
                        }
                    } else {
                        out += serializeClipboardNode(child, listDepth, false);
                    }
                });
                return out;
            }

            const inner = Array.from(node.childNodes).map(ch => serializeClipboardNode(ch, listDepth, insideListItem)).join('');
            if (['P', 'DIV', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE'].includes(tag)) {
                if (insideListItem) {
                    return inner.trim();
                }
                const clean = inner.trim();
                return clean ? `\n${clean}\n` : '';
            }
            return inner;
        }

        return serializeClipboardNode(doc.body, 0, false)
            .replace(/\r\n?/g, '\n')
            .replace(/\u00A0/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    } catch (e) {
        return '';
    }
}

function parsePastedContentToBlocks(rawText, baseIndent = 0, rawHtml = '') {
    let text = (rawText || '').replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ');
    // Chuẩn hóa ký hiệu LaTeX display \[ ... \] thành $$ ... $$
    text = text.replace(/\\\[([\s\S]*?)\\\]/g, '$$$$$1$$$$');
    // Tự động bọc các môi trường ma trận / mảng phép tính đứng riêng vào $$
    text = text.replace(/(?<!\$)(?:\\begin\{(array|align|matrix|pmatrix|bmatrix|cases|equation|gather)\}[\s\S]*?\\end\{\1\})(?!\$)/g, (m) => `\n$$${m}$$\n`);

    // 0. Kiểm tra nếu có dán HTML table đơn lẻ (Excel, Word, Google Docs/Sheets) khi chưa có token bảng hỗn hợp
    if (!text.includes('@@SCHOOLDB_TABLE_JSON:') && rawHtml && rawHtml.includes('<table')) {
        try {
            const parser = new DOMParser();
            const doc = parser.parseFromString(rawHtml, 'text/html');
            const tableEl = doc.querySelector('table');
            if (tableEl) {
                const rows = [];
                tableEl.querySelectorAll('tr').forEach(tr => {
                    const rowCells = [];
                    tr.querySelectorAll('th, td').forEach(td => {
                        rowCells.push(cleanPastedTableCellHtml(td));
                    });
                    if (rowCells.length > 0) rows.push(rowCells);
                });
                if (rows.length > 0) {
                    return [{
                        type: 'table',
                        content: JSON.stringify({ hasHeader: true, isFullWidth: false, tableWidth: 'max-content', rows }),
                        indent: baseIndent
                    }];
                }
            }
        } catch (e) {}
    }

    // 0.1 Kiểm tra nếu là bảng dữ liệu phân tách bằng tab (TSV copied from Excel / Google Sheets)
    if (text.includes('\t') && text.includes('\n')) {
        const rawLines = text.trim().split('\n');
        if (rawLines.length >= 2 && rawLines.some(l => l.includes('\t'))) {
            const rows = rawLines.map(l => l.split('\t').map(c => c.trim()));
            if (rows.every(r => r.length === rows[0].length && r.length >= 2)) {
                return [{
                    type: 'table',
                    content: JSON.stringify({ hasHeader: true, isFullWidth: false, tableWidth: 'max-content', rows }),
                    indent: baseIndent
                }];
            }
        }
    }

    // 0.2 Kiểm tra nếu toàn bộ đoạn text là bảng Markdown (| Col 1 | Col 2 |)
    const mdLines = text.trim().split('\n').map(l => l.trim());
    if (mdLines.length >= 2 && mdLines.every(l => l.startsWith('|') && l.endsWith('|'))) {
        const parsedRows = [];
        let hasSeparator = false;
        mdLines.forEach(line => {
            if (/^\|[\s\-:|]+\|$/.test(line)) {
                hasSeparator = true;
                return;
            }
            const cells = line.split('|').slice(1, -1).map(c => formatInlineMarkdown(c.trim()));
            if (cells.length > 0) parsedRows.push(cells);
        });
        if (parsedRows.length > 0) {
            return [{
                type: 'table',
                content: JSON.stringify({ hasHeader: hasSeparator, isFullWidth: false, tableWidth: 'max-content', rows: parsedRows }),
                indent: baseIndent
            }];
        }
    }

    const blocks = [];
    const pattern = /\$\$([\s\S]*?)\$\$/g;
    let lastIdx = 0;
    let match;

    function parseTextChunk(chunk) {
        if (!chunk) return;
        const rawLines = chunk.split('\n');
        let inCodeFence = false;
        let codeFenceLang = 'auto';
        let codeLines = [];

        for (let i = 0; i < rawLines.length; i++) {
            const rawLine = rawLines[i];
            const trimmed = rawLine.trim();

            if (inCodeFence) {
                if (trimmed.startsWith('```')) {
                    blocks.push({
                        type: 'code',
                        content: escapeHtml(codeLines.join('\n')),
                        indent: baseIndent,
                        codeLang: codeFenceLang
                    });
                    inCodeFence = false;
                    codeFenceLang = 'auto';
                    codeLines = [];
                } else {
                    codeLines.push(rawLine);
                }
                continue;
            }

            if (trimmed.startsWith('@@SCHOOLDB_TABLE_JSON:') && trimmed.endsWith('@@')) {
                const tableJson = trimmed.slice('@@SCHOOLDB_TABLE_JSON:'.length, -2);
                if (tableJson) {
                    blocks.push({ type: 'table', content: tableJson, indent: baseIndent });
                    continue;
                }
            }

            if (trimmed.startsWith('```')) {
                const singleLineMatch = trimmed.match(/^```([a-zA-Z0-9_+#-]*)\s+(.+?)```$/);
                if (singleLineMatch) {
                    blocks.push({
                        type: 'code',
                        content: escapeHtml(singleLineMatch[2]),
                        indent: baseIndent,
                        codeLang: normalizeCodeLang(singleLineMatch[1])
                    });
                } else {
                    inCodeFence = true;
                    codeFenceLang = normalizeCodeLang(trimmed.slice(3).trim());
                    codeLines = [];
                }
                continue;
            }

            if (!trimmed) continue;

            let blockType = 'text';
            let blockIndent = baseIndent;
            let m;

            const leadingSpaces = (rawLine.match(/^ */) || [''])[0].length;
            if (leadingSpaces >= 2) {
                blockIndent = Math.min(4, baseIndent + Math.floor(leadingSpaces / 2));
            }

            let blockContent = '';
            if ((m = trimmed.match(/^!\[(.*?)\]\((.+?)\)$/))) {
                blockType = 'image';
                blockContent = JSON.stringify({ src: m[2], caption: m[1] || '', width: 'fit-content', align: 'center', frameStyle: 'standard' });
            } else if (trimmed === '---') {
                blockType = 'divider';
                blockContent = '';
            } else if ((m = trimmed.match(/^###\s+(.*)$/))) {
                blockType = 'h3';
                blockContent = formatInlineMarkdown(m[1]);
            } else if ((m = trimmed.match(/^##\s+(.*)$/))) {
                blockType = 'h2';
                blockContent = formatInlineMarkdown(m[1]);
            } else if ((m = trimmed.match(/^#\s+(.*)$/))) {
                blockType = 'h1';
                blockContent = formatInlineMarkdown(m[1]);
            } else if ((m = trimmed.match(/^(?:[-*]\s+)?\[( |x|X)?\]\s*(.*)$/))) {
                blockType = 'todo';
                blockContent = (m[1] && m[1].toLowerCase() === 'x' ? '[x] ' : '') + formatInlineMarkdown(m[2]);
            } else if ((m = trimmed.match(/^[-*•]\s+(.*)$/))) {
                blockType = 'bullet';
                blockContent = formatInlineMarkdown(m[1]);
            } else if ((m = trimmed.match(/^\d+[.)]\s+(.*)$/))) {
                blockType = 'number';
                blockContent = formatInlineMarkdown(m[1]);
            } else if ((m = trimmed.match(/^>\s?(.*)$/))) {
                blockType = 'quote';
                blockContent = formatInlineMarkdown(m[1]);
            } else {
                blockContent = formatInlineMarkdown(trimmed);
            }

            blocks.push({
                type: blockType,
                content: blockContent,
                indent: blockIndent
            });
        }

        if (inCodeFence && codeLines.length) {
            blocks.push({
                type: 'code',
                content: escapeHtml(codeLines.join('\n')),
                indent: baseIndent,
                codeLang: codeFenceLang
            });
        }
    }

    while ((match = pattern.exec(text)) !== null) {
        const textBefore = text.substring(lastIdx, match.index);
        parseTextChunk(textBefore);

        const formula = match[1].trim();
        if (formula) {
            blocks.push({
                type: 'math',
                content: formula,
                indent: baseIndent
            });
        }
        lastIdx = pattern.lastIndex;
    }

    const textAfter = text.substring(lastIdx);
    parseTextChunk(textAfter);

    return blocks;
}

function handleBlockPaste(e) {
    let target = e.target;

    // Nếu người dùng đang dán trực tiếp vào ô nhập công thức LaTeX (.math-latex-input)
    if (target && target.classList && target.classList.contains('math-latex-input')) {
        let pastedText = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        if (pastedText) {
            pastedText = pastedText.trim()
                .replace(/^\\\[\s*/, '').replace(/\s*\\\]$/, '')
                .replace(/^\$\$\s*/, '').replace(/\s*\$\$$/, '')
                .replace(/^\$\s*/, '').replace(/\s*\$$/, '');
            e.preventDefault();
            document.execCommand('insertText', false, pastedText);
            const inputEvt = new Event('input', { bubbles: true });
            target.dispatchEvent(inputEvt);
            return;
        }
        return;
    }

    // Nếu người dùng đang dán trực tiếp vào một ô trong bảng (th hoặc td)
    const tableCell = target ? target.closest('th, td') : null;
    if (tableCell) {
        e.preventDefault();
        EditorHistory.recordBeforeAction();
        let plainText = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
        const html = e.clipboardData ? e.clipboardData.getData('text/html') : '';
        plainText = (plainText || '').replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ');

        let htmlToInsert = '';
        if (html && /(?:katex|mwe-math-element|data-latex|<math|<code\b)/i.test(html)) {
            const preprocessed = preprocessClipboardHtml(html);
            if (preprocessed) {
                htmlToInsert = formatInlineMarkdown(preprocessed.trim());
            }
        }
        if (!htmlToInsert && plainText && /`[^`\n]+`|\*\*[^*]+\*\*|\\\([^\n]+?\\\)|(^|[^\\$])\$(?!\$)([^$\n]+?)\$/.test(plainText)) {
            htmlToInsert = formatInlineMarkdown(plainText);
        }
        if (!htmlToInsert && html && (html.includes('<b>') || html.includes('<strong>') || html.includes('<i>') || html.includes('<em>'))) {
            const tempDiv = document.createElement('div');
            tempDiv.innerHTML = html;
            tempDiv.querySelectorAll('script, style, iframe, form, table, tr, td, th').forEach(el => el.remove());
            tempDiv.querySelectorAll('*').forEach(el => {
                el.removeAttribute('style');
                el.removeAttribute('class');
            });
            htmlToInsert = tempDiv.innerHTML.trim();
        }
        if (!htmlToInsert && plainText) {
            htmlToInsert = formatInlineMarkdown(plainText);
        }
        if (htmlToInsert) {
            document.execCommand('insertHTML', false, htmlToInsert);
        } else if (plainText) {
            document.execCommand('insertText', false, plainText);
        }
        triggerSave();
        EditorHistory.updateLastSnapshot();
        return;
    }

    let wrapper = target ? target.closest('.block-wrapper') : null;
    if (!wrapper) return;
    EditorHistory.record(true);

    // Multi-block selection paste replacement
    if (typeof selectedBlockWrappers !== 'undefined' && selectedBlockWrappers && selectedBlockWrappers.length > 0) {
        if (selectedBlockWrappers.includes(wrapper)) {
            const firstBlock = selectedBlockWrappers[0];
            const restBlocks = selectedBlockWrappers.slice(1);
            restBlocks.forEach(w => w.remove());
            clearBlockSelection();
            if (firstBlock) {
                const firstContent = firstBlock.querySelector('.block-content');
                if (firstContent) {
                    target = firstContent;
                    wrapper = firstBlock;
                    if (wrapper.getAttribute('data-type') !== 'code') {
                        target.innerHTML = '';
                    }
                }
            }
        } else {
            clearBlockSelection();
        }
    }

    // 1. Kiểm tra dán ảnh trực tiếp từ clipboard (Messenger, Snipping Tool, Win+Shift+S)
    const cbItems = e.clipboardData ? e.clipboardData.items : null;
    let pastedImageFile = null;
    if (cbItems) {
        for (let i = 0; i < cbItems.length; i++) {
            if (cbItems[i].type && cbItems[i].type.startsWith('image/')) {
                pastedImageFile = cbItems[i].getAsFile();
                break;
            }
        }
    }
    if (!pastedImageFile && e.clipboardData && e.clipboardData.files && e.clipboardData.files.length > 0) {
        for (let i = 0; i < e.clipboardData.files.length; i++) {
            if (e.clipboardData.files[i].type && e.clipboardData.files[i].type.startsWith('image/')) {
                pastedImageFile = e.clipboardData.files[i];
                break;
            }
        }
    }

    if (pastedImageFile) {
        e.preventDefault();
        e.stopPropagation();
        insertImageFromFile(pastedImageFile, wrapper);
        return;
    }

    let plainText = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    const html = e.clipboardData ? e.clipboardData.getData('text/html') : '';
    plainText = (plainText || '').replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ');

    // 1.5 Nếu đang đặt con trỏ TRONG khối Code (/code): giữ nguyên văn bản code và xuống dòng trong cùng khối
    if (wrapper.getAttribute('data-type') === 'code') {
        let codeInsert = plainText;
        if (!codeInsert && html) {
            codeInsert = decodeHtmlEntities(html);
        }
        if (!codeInsert) return;
        e.preventDefault();
        EditorHistory.recordBeforeAction();
        const offsets = getCodeSelectionOffsets(target);
        const curRaw = extractCodeFromDom(target);
        const start = offsets.inEl ? offsets.start : curRaw.length;
        const end = offsets.inEl ? offsets.end : curRaw.length;
        const nextCode = curRaw.slice(0, start) + codeInsert + curRaw.slice(end);
        applyRawCodeAndHighlight(wrapper, target, nextCode, true, start + codeInsert.length);
        closeSlashMenu();
        triggerSave();
        EditorHistory.updateLastSnapshot();
        return;
    }

    const currentIndent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);

    // 2. Kiểm tra nếu nội dung vừa copy là một đoạn Code thuần túy -> Tự động dán dạng Khối Code + hiện thanh tùy chọn Code ⇄ Text
    if (isLikelyCodeSnippet(plainText, html)) {
        let rawCodeSource = plainText;
        if (!rawCodeSource && html) {
            const tempDoc = new DOMParser().parseFromString(html, 'text/html');
            const pre = tempDoc.querySelector('pre');
            rawCodeSource = pre ? (pre.textContent || '') : decodeHtmlEntities(html);
        }
        const unwrapped = unwrapFencedCodeIfSingle(rawCodeSource);
        const cleanCode = unwrapped.code;
        if (cleanCode.trim()) {
            e.preventDefault();
            EditorHistory.recordBeforeAction();
            const existingRaw = (target.innerText || '').trim();
            let targetWrapper = wrapper;
            let targetContent = target;

            if (existingRaw) {
                targetWrapper = createBlockElement('code', escapeHtml(cleanCode), generateId(), currentIndent, null, null, false, {
                    rawCode: cleanCode,
                    codeLang: unwrapped.lang || 'auto'
                });
                wrapper.parentNode.insertBefore(targetWrapper, wrapper.nextSibling);
                targetContent = targetWrapper.querySelector('.block-content');
            } else {
                setBlockType(targetContent, 'code', '', { rawCode: cleanCode, codeLang: unwrapped.lang || 'auto' });
            }

            updateNumberPrefixes();
            closeSlashMenu();
            triggerSave();
            EditorHistory.updateLastSnapshot();
            if (targetContent) {
                setCaretOffsetInCode(targetContent, cleanCode.length);
            }
            showPasteOptionPill({
                mode: 'code',
                wrappers: [targetWrapper],
                rawText: cleanCode,
                indent: currentIndent,
                lang: unwrapped.lang || 'auto'
            });
            return;
        }
    }

    let text = plainText;

    // 3. Tiền xử lý clipboard: Khôi phục công thức LaTeX, danh sách, chữ đậm, bảng, <pre> & code pills nếu copy từ Antigravity, ChatGPT, Claude, DeepSeek, Web
    const htmlHasSpecialNodes = /<(?:pre|code|math|ul|ol|li|strong|b|table)\b|katex|mwe-math-element|data-latex/i.test(html);
    if (html && (htmlHasSpecialNodes || !text.includes('\n'))) {
        const preprocessedFromHtml = preprocessClipboardHtml(html);
        if (preprocessedFromHtml && (preprocessedFromHtml.includes('@@SCHOOLDB_TABLE_JSON:') || preprocessedFromHtml.includes('$$') || preprocessedFromHtml.includes('$') || preprocessedFromHtml.includes('`') || preprocessedFromHtml.includes('**') || preprocessedFromHtml.includes('\n'))) {
            text = preprocessedFromHtml;
        }
    }

    text = (text || '').replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ');
    if (!text && !html) return;

    const trimmedAll = text.trim();

    // 4. Kiểm tra nếu người dùng dán ĐƠN MỘT CÔNG THỨC TOÁN (Single Math Formula)
    const isSingleMathFormula = (
        (trimmedAll.startsWith('$$') && trimmedAll.endsWith('$$') && trimmedAll.length > 4 && !trimmedAll.slice(2, -2).includes('$$')) ||
        (trimmedAll.startsWith('\\[') && trimmedAll.endsWith('\\]') && trimmedAll.length > 4) ||
        (/^\\[a-zA-Z]+/.test(trimmedAll) && (trimmedAll.includes('\\neq') || trimmedAll.includes('\\implies') || trimmedAll.includes('\\frac') || trimmedAll.includes('\\begin{array}') || trimmedAll.includes('\\times') || trimmedAll.includes('&') || trimmedAll.includes('=')))
    );

    if (isSingleMathFormula) {
        e.preventDefault();
        EditorHistory.recordBeforeAction();
        const cleanFormula = trimmedAll
            .replace(/^\\\[\s*/, '').replace(/\s*\\\]$/, '')
            .replace(/^\$\$\s*/, '').replace(/\s*\$\$$/, '');
        setBlockType(target, 'math', cleanFormula);
        selectSingleBlock(wrapper);
        triggerSave();
        EditorHistory.updateLastSnapshot();
        return;
    }

    // 5. Phân tích nội dung clipboard thành danh sách khối hoàn chỉnh
    const parsedBlocks = parsePastedContentToBlocks(text, currentIndent, html);

    if (parsedBlocks.length > 1 || (parsedBlocks.length === 1 && parsedBlocks[0].type !== 'text')) {
        e.preventDefault();
        EditorHistory.recordBeforeAction();

        // Tách nội dung trước và sau con trỏ trong khối hiện tại nếu có
        let beforeHtml = '';
        let afterHtml = '';
        const sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && target.contains(sel.anchorNode)) {
            try {
                const range = sel.getRangeAt(0);
                const beforeRange = range.cloneRange();
                beforeRange.selectNodeContents(target);
                beforeRange.setEnd(range.startContainer, range.startOffset);
                const beforeFrag = beforeRange.cloneContents();
                const tempDivBefore = document.createElement('div');
                tempDivBefore.appendChild(beforeFrag);
                beforeHtml = tempDivBefore.innerHTML.trim();

                const afterRange = range.cloneRange();
                afterRange.selectNodeContents(target);
                afterRange.setStart(range.endContainer, range.endOffset);
                const afterFrag = afterRange.cloneContents();
                const tempDivAfter = document.createElement('div');
                tempDivAfter.appendChild(afterFrag);
                afterHtml = tempDivAfter.innerHTML.trim();
            } catch (err) {}
        }

        const firstBlock = parsedBlocks[0];
        const insertedWrappers = [];
        let lastWrapper = wrapper;
        let lastContentEl = target;

        if (firstBlock.type === 'code' && beforeHtml) {
            target.innerHTML = beforeHtml;
            const codeWrapper = createBlockElement(firstBlock.type, firstBlock.content, generateId(), firstBlock.indent !== undefined ? firstBlock.indent : currentIndent, null, null, false, firstBlock);
            wrapper.parentNode.insertBefore(codeWrapper, wrapper.nextSibling);
            insertedWrappers.push(codeWrapper);
            lastWrapper = codeWrapper;
            lastContentEl = codeWrapper.querySelector('.block-content');
        } else {
            // Khối đầu tiên: cập nhật trực tiếp vào khối hiện tại với nội dung đầy đủ
            if (firstBlock.type === 'code') {
                setBlockType(target, 'code', firstBlock.content, firstBlock);
            } else if (firstBlock.type !== 'image' && firstBlock.type !== 'math' && firstBlock.type !== 'table' && firstBlock.type !== 'divider' && firstBlock.type !== 'toc') {
                target.innerHTML = (beforeHtml ? beforeHtml + ' ' : '') + firstBlock.content;
                setBlockType(target, firstBlock.type, target.innerHTML);
            } else {
                // Khối đặc biệt (math, table, image, divider, toc)
                setBlockType(target, firstBlock.type, firstBlock.content);
            }
            if (firstBlock.indent !== undefined) {
                wrapper.setAttribute('data-indent', firstBlock.indent);
                wrapper.style.marginLeft = `${firstBlock.indent * 24}px`;
            }
            insertedWrappers.push(wrapper);
        }

        // Các khối tiếp theo: chèn nối tiếp bên dưới
        for (let i = 1; i < parsedBlocks.length; i++) {
            const b = parsedBlocks[i];
            const newWrapper = createBlockElement(b.type, b.content, generateId(), b.indent !== undefined ? b.indent : currentIndent, null, null, false, b);
            lastWrapper.parentNode.insertBefore(newWrapper, lastWrapper.nextSibling);
            lastWrapper = newWrapper;
            lastContentEl = newWrapper.querySelector('.block-content');
            insertedWrappers.push(newWrapper);
        }

        // Nếu có phần nội dung sau con trỏ, ghép vào khối cuối cùng
        if (afterHtml && lastContentEl && lastContentEl.contentEditable !== 'false' && lastWrapper.getAttribute('data-type') !== 'code') {
            lastContentEl.innerHTML += (lastContentEl.innerHTML ? ' ' : '') + afterHtml;
        }

        // Nếu khối cuối cùng vừa dán là Bảng hoặc Code (hoặc math/image/divider), tự động tạo sẵn một dòng văn bản trống bên dưới
        // để người dùng có thể nhấp chuột hoặc tiếp tục gõ xuống dòng ngay lập tức mà không bị kẹt con trỏ
        const lastType = lastWrapper ? lastWrapper.getAttribute('data-type') : '';
        let trailingCreated = false;
        if (['table', 'code', 'math', 'image', 'divider', 'embed'].includes(lastType)) {
            if (!lastWrapper.nextElementSibling) {
                const emptyTextBlock = createBlockElement('text', '', generateId(), currentIndent);
                lastWrapper.parentNode.insertBefore(emptyTextBlock, lastWrapper.nextSibling);
                insertedWrappers.push(emptyTextBlock);
                lastWrapper = emptyTextBlock;
                lastContentEl = emptyTextBlock.querySelector('.block-content');
                trailingCreated = true;
            }
        }

        updateNumberPrefixes();

        if (trailingCreated && lastContentEl) {
            lastContentEl.focus();
            setCaretAtEnd(lastContentEl);
        } else if (lastContentEl && lastContentEl.contentEditable !== 'false') {
            lastContentEl.focus();
            if (lastWrapper.getAttribute('data-type') === 'code') {
                setCaretOffsetInCode(lastContentEl, extractCodeFromDom(lastContentEl).length);
            } else {
                setCaretAtEnd(lastContentEl);
            }
        }

        closeSlashMenu();
        triggerSave();
        EditorHistory.updateLastSnapshot();

        // Hiện thanh chuyển đổi sang Khối Code nếu dán nhiều dòng văn bản không phải bảng/ảnh/math/code đơn
        const hasOnlyCode = parsedBlocks.length === 1 && parsedBlocks[0].type === 'code';
        const isSpecialSingle = parsedBlocks.length === 1 && ['table', 'image', 'math', 'embed'].includes(parsedBlocks[0].type);
        if (!hasOnlyCode && !isSpecialSingle && plainText.trim()) {
            showPasteOptionPill({
                mode: 'text',
                wrappers: insertedWrappers,
                rawText: plainText,
                indent: currentIndent,
                lang: 'auto'
            });
        }
        return;
    }

    // 6. Nếu chỉ là 1 khối text hoặc đoạn văn bản đơn giản: ưu tiên render markdown inline (`code`, **bold**, $math$) trước khi chèn HTML thô
    const hasInlineMarkdown = /`[^`\n]+`|\*\*[^*]+\*\*|\\\([^\n]+?\\\)|(^|[^\\$])\$(?!\$)([^$\n]+?)\$/.test(text);
    if (hasInlineMarkdown) {
        const formattedInline = formatInlineMarkdown(text);
        if (formattedInline) {
            e.preventDefault();
            EditorHistory.recordBeforeAction();
            document.execCommand('insertHTML', false, formattedInline);
            checkMarkdownShortcuts(target);
            triggerSave();
            EditorHistory.updateLastSnapshot();
            return;
        }
    }

    const cleanInlineHtml = extractCleanInlineHtml(html);
    if (cleanInlineHtml && (cleanInlineHtml.includes('<') || cleanInlineHtml.includes('style='))) {
        e.preventDefault();
        EditorHistory.recordBeforeAction();
        document.execCommand('insertHTML', false, cleanInlineHtml);
        checkMarkdownShortcuts(target);
        triggerSave();
        EditorHistory.updateLastSnapshot();
        if (plainText.includes('\n') || /[{}();=<>/\\#]/.test(plainText)) {
            showPasteOptionPill({ mode: 'text', wrappers: [wrapper], rawText: plainText, indent: currentIndent, lang: 'auto' });
        }
        return;
    }

    e.preventDefault();
    EditorHistory.recordBeforeAction();
    document.execCommand('insertText', false, text);
    checkMarkdownShortcuts(target);
    triggerSave();
    EditorHistory.updateLastSnapshot();
    if (plainText.includes('\n') || /[{}();=<>/\\#]/.test(plainText)) {
        showPasteOptionPill({ mode: 'text', wrappers: [wrapper], rawText: plainText, indent: currentIndent, lang: 'auto' });
    }
}

function openSlashMenu(target, query = '') {
    const rect = target.getBoundingClientRect();
    elements.slashMenu.style.display = 'block';
    elements.slashMenu.style.top = `${rect.bottom + 5}px`;
    elements.slashMenu.style.left = `${rect.left}px`;
    
    // Đảm bảo mục Bảng (Table) & Embed (HTML Interactive Widget) luôn có mặt trong DOM ngay cả khi HTML bị cache cũ
    let tableItem = elements.slashMenu.querySelector('.slash-menu-item[data-type="table"]');
    if (!tableItem) {
        tableItem = document.createElement('div');
        tableItem.className = 'slash-menu-item';
        tableItem.setAttribute('data-type', 'table');
        tableItem.setAttribute('data-keywords', 'table bang grid spreadsheet cot hang row column du lieu');
        tableItem.innerHTML = `
            <div class="item-icon"><i class="ri-table-line"></i></div>
            <div class="item-info">
                <div class="item-title">Table (Bảng)</div>
                <div class="item-desc">Tạo bảng dữ liệu hàng & cột linh hoạt.</div>
            </div>
        `;
        tableItem.addEventListener('click', () => applySlashCommand('table'));
        const tocItem = elements.slashMenu.querySelector('.slash-menu-item[data-type="toc"]');
        if (tocItem && tocItem.nextSibling) {
            elements.slashMenu.insertBefore(tableItem, tocItem.nextSibling);
        } else {
            elements.slashMenu.appendChild(tableItem);
        }
    }

    let embedItem = elements.slashMenu.querySelector('.slash-menu-item[data-type="embed"]');
    if (!embedItem) {
        embedItem = document.createElement('div');
        embedItem.className = 'slash-menu-item';
        embedItem.setAttribute('data-type', 'embed');
        embedItem.setAttribute('data-keywords', 'embed html widget interactive svg iframe so do mach dien can bus nhung mo phong');
        embedItem.innerHTML = `
            <div class="item-icon"><i class="ri-code-s-slash-line"></i></div>
            <div class="item-info">
                <div class="item-title">Sơ đồ HTML tương tác (Embed)</div>
                <div class="item-desc">Chạy trực tiếp widget, sơ đồ SVG/JS, mô phỏng mạch điện.</div>
            </div>
        `;
        embedItem.addEventListener('click', () => applySlashCommand('embed'));
        if (tableItem && tableItem.nextSibling) {
            elements.slashMenu.insertBefore(embedItem, tableItem.nextSibling);
        } else {
            elements.slashMenu.appendChild(embedItem);
        }
    }

    // Filter items
    const items = elements.slashMenu.querySelectorAll('.slash-menu-item');
    let hasVisible = false;
    let firstVisible = null;
    items.forEach(item => {
        const title = (item.querySelector('.item-title')?.textContent || '').toLowerCase();
        const type = (item.getAttribute('data-type') || '').toLowerCase();
        const keywords = (item.getAttribute('data-keywords') || '').toLowerCase();
        if (title.includes(query) || type.includes(query) || keywords.includes(query)) {
            item.style.display = 'flex';
            hasVisible = true;
            if (!firstVisible) firstVisible = item;
        } else {
            item.style.display = 'none';
            item.classList.remove('selected');
        }
    });

    // Tự động đánh dấu mục đầu tiên phù hợp để nhấn Enter là chọn ngay
    items.forEach(it => it.classList.remove('selected'));
    if (firstVisible) {
        firstVisible.classList.add('selected');
    }
    
    if (!hasVisible) {
        closeSlashMenu();
    }
}

function closeSlashMenu() {
    elements.slashMenu.style.display = 'none';
}

function applySlashCommand(type) {
    if (activeBlockElement) {
        const wrapper = activeBlockElement.closest('.block-wrapper');
        // Remove the /command string
        activeBlockElement.innerText = activeBlockElement.innerText.replace(/\/[a-zA-Z0-9_-]*$/, '');
        
        if (type === 'image') {
            closeSlashMenu();
            openImageModalForTarget(wrapper);
            return;
        }

        if (type === 'math') {
            closeSlashMenu();
            setBlockType(activeBlockElement, 'math', '');
            const editorPanel = activeBlockElement.querySelector('.math-editor-panel');
            if (editorPanel) {
                editorPanel.style.display = 'block';
                const input = editorPanel.querySelector('.math-latex-input');
                if (input) setTimeout(() => input.focus(), 60);
            }
            triggerSave();
            return;
        }

        if (type === 'embed') {
            closeSlashMenu();
            setBlockType(activeBlockElement, 'embed', '');
            if (wrapper && !wrapper.nextElementSibling) {
                const indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
                const newWrapper = createBlockElement('text', '', generateId(), indent);
                wrapper.parentNode.insertBefore(newWrapper, wrapper.nextSibling);
            }
            triggerSave();
            return;
        }

        if (type === 'table') {
            closeSlashMenu();
            setBlockType(activeBlockElement, 'table', '');
            if (wrapper && !wrapper.nextElementSibling) {
                const indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
                const newWrapper = createBlockElement('text', '', generateId(), indent);
                wrapper.parentNode.insertBefore(newWrapper, wrapper.nextSibling);
            }
            triggerSave();
            return;
        }

        if (type === 'code') {
            closeSlashMenu();
            setBlockType(activeBlockElement, 'code', '');
            if (wrapper && !wrapper.nextElementSibling) {
                const indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
                const newWrapper = createBlockElement('text', '', generateId(), indent);
                wrapper.parentNode.insertBefore(newWrapper, wrapper.nextSibling);
            }
            triggerSave();
            return;
        }

        setBlockType(activeBlockElement, type);
        activeBlockElement.focus();
        
        // Move cursor to end
        const range = document.createRange();
        const sel = window.getSelection();
        range.selectNodeContents(activeBlockElement);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
        
        triggerSave();
    }
    closeSlashMenu();
}

function setBlockType(element, type, initialContent = '', blockMeta = null) {
    const wrapper = element.closest('.block-wrapper');
    const prefixEl = wrapper ? wrapper.querySelector('.block-prefix') : null;

    // Nếu chuyển từ khối Code sang loại khác, dọn dẹp khung IDE trước
    if (type !== 'code' && wrapper && wrapper.querySelector('.code-block-shell')) {
        cleanupCodeBlockUI(wrapper, element);
    }
    
    // Update prefix based on type
    let prefix = '';
    const isToggle = type === 'toggle' || (type && type.startsWith('toggle-'));
    
    if (type === 'todo') {
        let checked = element.style.textDecoration === 'line-through';
        if (typeof initialContent === 'string' && initialContent.startsWith('[x] ')) {
            checked = true;
            element.innerHTML = initialContent.slice(4);
            element.style.textDecoration = 'line-through';
            element.style.opacity = '0.5';
        }
        prefix = `<input type="checkbox" class="todo-cb" ${checked ? 'checked' : ''} onclick="toggleTodo(this)">`;
    } else {
        if (element.style.textDecoration === 'line-through') {
            element.style.textDecoration = 'none';
            element.style.opacity = '1';
        }
        if (isToggle) {
            prefix = `<i class="ri-arrow-right-s-line toggle-icon open" onclick="toggleBlockOpen(this)"></i>`;
        } else if (type === 'bullet') {
            prefix = `<span class="bullet-dot">•</span>`;
        } else if (type === 'number') {
            prefix = `<span class="number-prefix">1.</span>`;
        } else if (type === 'quote') {
            prefix = `<div class="quote-bar"></div>`;
        } else if (type === 'callout') {
            prefix = `<span class="callout-icon">💡</span>`;
        } else if (type === 'divider') {
            element.innerHTML = `<hr class="divider-line">`;
            element.contentEditable = false;
        } else if (type === 'toc') {
            renderTableOfContents(element);
            element.contentEditable = false;
        } else if (type === 'image') {
            renderImageBlock(element, initialContent);
            element.contentEditable = false;
        } else if (type === 'math') {
            renderMathBlock(element, initialContent);
            element.contentEditable = false;
        } else if (type === 'table') {
            renderTableBlock(element, initialContent);
            element.contentEditable = false;
        } else if (type === 'embed') {
            renderEmbedBlock(element, initialContent);
            element.contentEditable = false;
        }
    }
    
    // Ràng buộc thụt đầu dòng (indentation constraints) cho tiêu đề Heading
    if (wrapper) {
        if (type === 'h1' || type === 'toggle-h1') {
            wrapper.setAttribute('data-indent', 0);
            wrapper.style.marginLeft = '0px';
        } else if (type === 'h2' || type === 'toggle-h2') {
            let curIndent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
            if (curIndent > 1) {
                wrapper.setAttribute('data-indent', 1);
                wrapper.style.marginLeft = '24px';
            }
        } else if (type === 'h3' || type === 'toggle-h3') {
            let curIndent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
            if (curIndent > 2) {
                wrapper.setAttribute('data-indent', 2);
                wrapper.style.marginLeft = '48px';
            }
        }
    }

    if (type !== 'divider' && type !== 'image' && type !== 'toc' && type !== 'math' && type !== 'table') {
        const page = appState.pages[appState.activePageId];
        const isLocked = page && page.locked;
        element.contentEditable = !isLocked;
    }

    if (prefixEl) {
        prefixEl.innerHTML = prefix;
        if (!prefix) {
            prefixEl.style.display = 'none';
        } else {
            prefixEl.style.display = 'flex';
        }
    }

    let classes = `block-content block-type-${type}`;
    if (type === 'toggle-h1') classes += ' block-type-h1 block-type-toggle-h1 block-type-toggle';
    if (type === 'toggle-h2') classes += ' block-type-h2 block-type-toggle-h2 block-type-toggle';
    if (type === 'toggle-h3') classes += ' block-type-h3 block-type-toggle-h3 block-type-toggle';
    element.className = classes;
    
    element.setAttribute('data-type', type);
    if (wrapper) wrapper.setAttribute('data-type', type);

    if (type === 'code' && wrapper) {
        setupCodeBlockUI(wrapper, element, initialContent, blockMeta);
    }
    
    let placeholder = "Type '/' for commands";
    if (type === 'h1' || type === 'toggle-h1') placeholder = "Heading 1";
    if (type === 'h2' || type === 'toggle-h2') placeholder = "Heading 2";
    if (type === 'h3' || type === 'toggle-h3') placeholder = "Heading 3";
    if (type === 'bullet') placeholder = "Danh sách chấm";
    if (type === 'number') placeholder = "Danh sách số";
    if (type === 'todo') placeholder = "To-do";
    if (type === 'code') placeholder = "Code snippet";
    if (type === 'quote') placeholder = "Empty quote";
    if (type === 'toggle') placeholder = "Toggle";
    if (type === 'image' || type === 'divider' || type === 'toc' || type === 'math' || type === 'table' || type === 'embed') {
        element.removeAttribute('data-placeholder');
    } else {
        element.setAttribute('data-placeholder', placeholder);
    }
}

function renderTableOfContents(element) {
    const headings = [];
    elements.blockEditor.querySelectorAll('.block-wrapper').forEach(wrapper => {
        const type = wrapper.getAttribute('data-type') || '';
        if (['h1', 'h2', 'h3', 'toggle-h1', 'toggle-h2', 'toggle-h3'].includes(type)) {
            const contentEl = wrapper.querySelector('.block-content');
            const text = contentEl.innerText.trim();
            if (text) {
                const level = type.includes('h1') ? 0 : (type.includes('h2') ? 1 : 2);
                headings.push({ id: wrapper.getAttribute('data-id'), text, level });
            }
        }
    });

    if (headings.length === 0) {
        element.innerHTML = `
            <div class="toc-container">
                <div class="toc-header"><i class="ri-list-check-2"></i> Table of contents</div>
                <div style="font-size: 13px; color: var(--text-secondary); font-style: italic;">No headings on this page yet. Add H1, H2, or Toggle Headings to see the outline.</div>
            </div>
        `;
    } else {
        const itemsHtml = headings.map(h => `
            <div class="toc-item indent-${h.level}" onclick="scrollToBlock('${h.id}')">
                ${h.text}
            </div>
        `).join('');
        element.innerHTML = `
            <div class="toc-container">
                <div class="toc-header"><i class="ri-list-check-2"></i> Table of contents</div>
                <div class="toc-list">${itemsHtml}</div>
            </div>
        `;
    }
}

function scrollToBlock(id) {
    const el = document.querySelector(`.block-wrapper[data-id="${id}"]`);
    if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        el.style.transition = 'background 0.3s';
        el.style.background = 'rgba(59, 130, 246, 0.2)';
        setTimeout(() => { el.style.background = ''; }, 1000);
    }
}

function refreshToc() {
    const tocs = elements.blockEditor.querySelectorAll('.block-type-toc');
    tocs.forEach(t => renderTableOfContents(t));
}

// Start app
window.addEventListener('DOMContentLoaded', initApp);

// --- VOCABULARY & FLASHCARDS MODULE ---
const defaultVocabItems = [
    {
        id: 'v_mhu',
        word: 'MHU',
        phonetic: '/ˌem.eɪtʃˈjuː/',
        fullform: 'Media Head Unit',
        meaning: 'Đầu phát đa phương tiện: thiết bị điều khiển màn hình trung tâm, âm thanh và kết nối giải trí trên ô tô',
        example: 'The MHU communicates with the instrument cluster and telematics box via the CAN bus.',
        tag: 'Acronym',
        status: 'learning',
        createdAt: 1715000500000
    },
    {
        id: 'v_ecu',
        word: 'ECU',
        phonetic: '/ˌiː.siːˈjuː/',
        fullform: 'Electronic Control Unit',
        meaning: 'Bộ điều khiển điện tử: máy tính vi xử lý nhúng điều khiển các hệ thống cơ điện tử trên ô tô',
        example: 'Engine ECUs receive inputs from various sensors to determine the optimal ignition timing.',
        tag: 'Acronym',
        status: 'learning',
        createdAt: 1715000600000
    },
    {
        id: 'v_ota',
        word: 'OTA',
        phonetic: '/ˌoʊ.tiːˈeɪ/',
        fullform: 'Over-The-Air',
        meaning: 'Cập nhật phần mềm không dây: công nghệ tải và cài đặt bản cập nhật firmware qua sóng viễn thông/Wi-Fi',
        example: 'Modern electric vehicles receive regular OTA updates to upgrade software features remotely.',
        tag: 'Acronym',
        status: 'mastered',
        createdAt: 1715000700000
    },
    {
        id: 'v1',
        word: 'Microcontroller',
        phonetic: '/ˌmaɪ.kroʊ.kənˈtroʊ.lɚ/',
        meaning: 'Vi điều khiển: chip tích hợp bộ vi xử lý, bộ nhớ và các ngoại vi điều khiển phần cứng',
        example: 'Modern automotive ECUs rely on a high-performance 32-bit microcontroller.',
        tag: 'TechAdvanced',
        status: 'learning',
        createdAt: 1715000000000
    },
    {
        id: 'v2',
        word: 'Concurrency',
        phonetic: '/kənˈkɝː.ən.si/',
        meaning: 'Tính đồng thời: khả năng phân chia và xử lý nhiều tác vụ cùng lúc mà không xung đột tài nguyên',
        example: 'Concurrency control is critical for high-throughput distributed systems.',
        tag: 'TechAdvanced',
        status: 'mastered',
        createdAt: 1715001000000
    },
    {
        id: 'v3',
        word: 'Refactoring',
        phonetic: '/riːˈfæk.tər.ɪŋ/',
        meaning: 'Tái cấu trúc mã nguồn: cải thiện thiết kế cấu trúc code bên trong mà không làm đổi hành vi bên ngoài',
        example: 'Regular code refactoring improves software maintainability and performance.',
        tag: 'TechCommon',
        status: 'mastered',
        createdAt: 1715002000000
    },
    {
        id: 'v4',
        word: 'Latency',
        phonetic: '/ˈleɪ.tən.si/',
        meaning: 'Độ trễ: khoảng thời gian trôi qua từ khi một gói dữ liệu được gửi đến khi nhận được phản hồi',
        example: 'We optimized our network layer to achieve sub-millisecond API latency.',
        tag: 'TechCommon',
        status: 'learning',
        createdAt: 1715003000000
    },
    {
        id: 'v5',
        word: 'Collaborate',
        phonetic: '/kəˈlæb.ə.reɪt/',
        meaning: 'Hợp tác, cộng tác cùng làm việc trong dự án hoặc đàm phán công việc',
        example: 'Engineers collaborate with the product team to design better user experiences.',
        tag: 'TOEIC',
        status: 'mastered',
        createdAt: 1715004000000
    },
    {
        id: 'v6',
        word: 'Negotiate',
        phonetic: '/nəˈɡoʊ.ʃi.eɪt/',
        meaning: 'Thương lượng, đàm phán để đạt được thỏa thuận hợp đồng',
        example: 'The project manager will negotiate contract terms with key vendors next Monday.',
        tag: 'TOEIC',
        status: 'learning',
        createdAt: 1715005000000
    },
    {
        id: 'v7',
        word: 'Serendipity',
        phonetic: '/ˌser.ənˈdɪp.ə.t̬i/',
        meaning: 'Sự tình cờ may mắn, sự khám phá ngẫu nhiên đầy giá trị',
        example: 'Finding the optimal algorithm in an old school notebook was pure serendipity.',
        tag: 'Other',
        status: 'learning',
        createdAt: 1715006000000
    }
];

// Bản đồ phát âm chữ cái tiếng Anh chuẩn quốc tế IPA
const LETTER_IPA_MAP = {
    'A': 'eɪ', 'B': 'biː', 'C': 'siː', 'D': 'diː', 'E': 'iː', 'F': 'ef', 'G': 'dʒiː',
    'H': 'eɪtʃ', 'I': 'aɪ', 'J': 'dʒeɪ', 'K': 'keɪ', 'L': 'el', 'M': 'em', 'N': 'en',
    'O': 'oʊ', 'P': 'piː', 'Q': 'kjuː', 'R': 'ɑːr', 'S': 'es', 'T': 'tiː', 'U': 'juː',
    'V': 'viː', 'W': 'ˈdʌb.əl.juː', 'X': 'eks', 'Y': 'waɪ', 'Z': 'ziː'
};

function getAcronymLetterIPA(word) {
    if (!word) return '';
    const clean = word.replace(/[^A-Za-z]/g, '').toUpperCase();
    if (!clean || clean.length < 2 || clean.length > 7) return '';
    const parts = clean.split('').map(ch => LETTER_IPA_MAP[ch] || ch);
    if (parts.length === 1) return `/${parts[0]}/`;
    const last = parts.pop();
    return `/ˌ${parts.join('.')}ˈ${last}/`;
}

// Bộ phân tích văn bản danh sách từ vựng chuẩn Quizlet / Excel / Text (Hỗ trợ Phiên âm IPA & Chế độ Từ viết tắt riêng biệt)
function parseQuizletVocabText(rawText, termSep = 'auto', rowSep = 'newline', defaultTag = 'auto', isAcronymMode = false) {
    if (!rawText || !rawText.trim()) return [];

    let rows = [];
    if (rowSep === 'semicolon') {
        rows = rawText.split(';');
    } else {
        rows = rawText.split(/\r?\n/);
    }

    const results = [];

    rows.forEach(row => {
        let line = row.trim();
        if (!line) return;
        if (line.startsWith('//') || line.startsWith('#')) return;

        // 1. Trích xuất phiên âm IPA từ bất kỳ vị trí nào trong dòng: /.../ hoặc [...]
        let phonetic = '';
        const ipaMatch = line.match(/[\/\[]([^\/\]]{2,50})[\/\]]/);
        if (ipaMatch) {
            phonetic = '/' + ipaMatch[1].trim() + '/';
            // Thay thế đoạn phiên âm bằng khoảng trắng để không ảnh hưởng phân tách các phần còn lại
            line = line.replace(ipaMatch[0], ' ');
        }

        // 2. Chuẩn hóa khoảng trắng quanh dấu gạch nối, ví dụ "(n)- Ngành" -> "(n) - Ngành"
        let normLine = line.replace(/([^\s])[-–—]/g, '$1 - ').replace(/[-–—]([^\s])/g, ' - $1');

        let rawParts = [];
        if (termSep === 'tab') {
            rawParts = line.split('\t');
        } else if (termSep === 'dash') {
            rawParts = normLine.split(/\s+[-–—]\s+/);
        } else if (termSep === 'colon') {
            rawParts = normLine.split(/\s*[:]\s*/);
        } else if (termSep === 'comma') {
            rawParts = normLine.split(/\s*[,]\s*/);
        } else {
            // Tự động nhận diện (Ưu tiên Tab -> Spaced Dash -> Colon -> Unspaced Dash -> Comma)
            if (line.includes('\t')) {
                rawParts = line.split('\t');
            } else if (/\s+[-–—]\s+/.test(normLine)) {
                rawParts = normLine.split(/\s+[-–—]\s+/);
            } else if (normLine.includes(':')) {
                rawParts = normLine.split(/\s*[:]\s*/);
            } else if (/\s*[-–—]\s*/.test(normLine)) {
                rawParts = normLine.split(/\s*[-–—]\s*/);
            } else if (normLine.includes(',')) {
                rawParts = normLine.split(/\s*[,]\s*/);
            } else {
                rawParts = [normLine];
            }
        }

        rawParts = rawParts.map(p => p.trim()).filter(Boolean);
        if (rawParts.length === 0) return;

        let word = rawParts[0];
        let fullform = '';
        let meaning = '';

        // Tự động nhận diện từ viết tắt nếu word là 2-7 chữ cái hoa viết liền (ví dụ: MHU, ECU, OTA) VÀ có từ 3 phần trở lên
        const isUpperAcronym = /^[A-Z0-9]{2,7}$/.test(word) && word === word.toUpperCase();
        const shouldBeAcronym = isAcronymMode || (isUpperAcronym && rawParts.length >= 3);

        if (shouldBeAcronym) {
            // Luồng từ viết tắt: Đẩy từ viết tắt lên trước, full form là từ chính đi kèm
            if (rawParts.length >= 3) {
                word = rawParts[0];
                fullform = rawParts[1];
                meaning = rawParts.slice(2).join(' - ');
            } else if (rawParts.length === 2) {
                word = rawParts[0];
                fullform = rawParts[1];
                meaning = '';
            } else {
                word = rawParts[0];
            }
        } else {
            // Luồng từ vựng thông thường (không bao giờ gán Full Form tránh nhầm lẫn)
            if (rawParts.length >= 2) {
                word = rawParts[0];
                meaning = rawParts.slice(1).join(' - ');
            } else {
                word = rawParts[0];
                meaning = '';
            }
        }

        // Xóa dấu gạch nối thừa ở đầu câu nghĩa nếu có
        meaning = meaning.replace(/^[\s\-–—]+/, '').trim();

        let tag = defaultTag;
        if (tag === 'auto') {
            if (shouldBeAcronym || fullform || isUpperAcronym) {
                tag = 'Acronym';
            } else {
                tag = 'TechCommon';
            }
        }

        // 3. Nếu là từ viết tắt mà chưa có phiên âm, tự động sinh phiên âm chuẩn từng chữ cái
        if (!phonetic && (tag === 'Acronym' || isUpperAcronym)) {
            phonetic = getAcronymLetterIPA(word);
        }

        if (word) {
            results.push({
                word,
                phonetic: phonetic || '',
                fullform: fullform || '',
                meaning: meaning || 'Chưa có nghĩa',
                example: '',
                tag,
                status: 'learning'
            });
        }
    });

    return results;
}

const vocab = {
    items: [],
    activeTag: 'all',
    searchQuery: '',
    currentView: 'list',
    flashcardIndex: 0,
    flashcardDeck: [],

    getTagInfo: (tag) => {
        switch (tag) {
            case 'Acronym':
                return { label: 'Từ viết tắt', icon: '🔤', cls: 'tag-acronym' };
            case 'TechAdvanced':
                return { label: 'Kỹ thuật chuyên sâu', icon: '🔧', cls: 'tag-tech-adv' };
            case 'TechCommon':
                return { label: 'Kỹ thuật quen thuộc', icon: '💻', cls: 'tag-tech-com' };
            case 'TOEIC':
                return { label: 'Tiếng Anh TOEIC', icon: '🎯', cls: 'tag-toeic' };
            case 'Other':
            default:
                return { label: 'Khác', icon: '📝', cls: 'tag-other' };
        }
    },

    initVocab: () => {
        const user = appState.currentUser || 'school';
        const key = getVocabStorageKey(user);
        let stored = localStorage.getItem(key);
        if (!stored && user === 'school') {
            stored = localStorage.getItem('schooldb_vocab_items');
        }
        if (stored) {
            try {
                vocab.items = JSON.parse(stored);
                // Migrate any old legacy tags
                vocab.items.forEach(item => {
                    if (item.tag === 'Tech') item.tag = 'TechCommon';
                    else if (item.tag === 'IELTS') item.tag = 'TOEIC';
                    else if (item.tag === 'Daily' || item.tag === 'General' || !item.tag) item.tag = 'Other';
                    if (!item.user) item.user = user;
                });
            } catch (e) {
                vocab.items = (user === 'water') ? [] : defaultVocabItems;
            }
        } else {
            if (user === 'water') {
                vocab.items = [
                    {
                        id: 'v_water_starter_1',
                        word: 'Streamline',
                        phonetic: '/ˈstriːm.laɪn/',
                        meaning: 'Hợp lý hoá, tối ưu và sắp xếp mạch lạc quy trình',
                        tag: 'TechCommon',
                        example: 'We need to streamline our workflows to increase efficiency.',
                        status: 'learning',
                        user: 'water',
                        createdAt: Date.now()
                    },
                    {
                        id: 'v_water_starter_2',
                        word: 'Flow State',
                        phonetic: '/fləʊ steɪt/',
                        meaning: 'Trạng thái tập trung sâu, liền mạch và hiệu suất cao',
                        tag: 'TechCommon',
                        example: 'Deep work and quiet environments help engineers enter the flow state.',
                        status: 'learning',
                        user: 'water',
                        createdAt: Date.now()
                    }
                ];
            } else {
                vocab.items = defaultVocabItems;
            }
            vocab.save();
        }
        vocab.renderStats();
        vocab.renderGrid();
        vocab.initDeck();
    },

    save: (itemToSync) => {
        const user = appState.currentUser || 'school';
        const key = getVocabStorageKey(user);
        localStorage.setItem(key, JSON.stringify(vocab.items));
        if (user === 'school') {
            localStorage.setItem('schooldb_vocab_items', JSON.stringify(vocab.items));
        }
        vocab.renderStats();
        broadcastLocalChange('vocab-updated', { count: vocab.items.length, user });

        if (db) {
            if (itemToSync && itemToSync.id) {
                if (!itemToSync.user) itemToSync.user = user;
                db.collection('vocab_items').doc(itemToSync.id).set(itemToSync, { merge: true })
                    .catch(err => console.warn('Vocab cloud sync warning:', err));
            } else {
                clearTimeout(vocabSyncTimeout);
                vocabSyncTimeout = setTimeout(() => {
                    const batch = db.batch();
                    let count = 0;
                    vocab.items.forEach(item => {
                        if (item && item.id && item.word) {
                            if (!item.user) item.user = user;
                            batch.set(db.collection('vocab_items').doc(item.id), item, { merge: true });
                            count++;
                            if (count >= 400) return;
                        }
                    });
                    if (count > 0) batch.commit().catch(err => console.warn('Vocab batch sync warning:', err));
                }, 800);
            }
        }
    },

    renderStats: () => {
        const total = vocab.items.length;
        const mastered = vocab.items.filter(i => i.status === 'mastered').length;
        const learning = total - mastered;

        const totalEl = document.getElementById('stat-total-words');
        const masteredEl = document.getElementById('stat-mastered-words');
        const learningEl = document.getElementById('stat-learning-words');

        if (totalEl) totalEl.textContent = total;
        if (masteredEl) masteredEl.textContent = mastered;
        if (learningEl) learningEl.textContent = learning;
    },

    renderGrid: () => {
        const grid = document.getElementById('vocab-grid');
        if (!grid) return;

        let filtered = vocab.items.filter(item => {
            const matchesTag = vocab.activeTag === 'all' || item.tag === vocab.activeTag;
            const q = vocab.searchQuery.toLowerCase();
            const matchesQuery = !q || 
                item.word.toLowerCase().includes(q) || 
                item.meaning.toLowerCase().includes(q) ||
                (item.fullform && item.fullform.toLowerCase().includes(q));
            return matchesTag && matchesQuery;
        });

        if (filtered.length === 0) {
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; text-align: center; padding: 48px; color: var(--text-secondary);">
                    <i class="ri-inbox-line" style="font-size: 40px; opacity: 0.5;"></i>
                    <p style="margin-top: 12px; font-size: 15px;">Chưa tìm thấy từ vựng nào trong danh mục này.</p>
                    <button class="btn btn-primary" style="margin-top: 14px;" onclick="vocab.openAddModal()">
                        <i class="ri-add-line"></i> Thêm từ mới
                    </button>
                </div>
            `;
            return;
        }

        grid.innerHTML = filtered.map(item => {
            const tagInfo = vocab.getTagInfo(item.tag);
            return `
            <div class="vocab-card" data-id="${item.id}">
                <div>
                    <div class="vocab-card-header">
                        <div class="vocab-card-word">
                            <span>${escapeHtml(item.word)}</span>
                            <i class="ri-volume-up-line vocab-audio-icon" onclick="event.stopPropagation(); vocab.speakWord('${escapeJs(item.word)}')" title="Nghe phát âm"></i>
                        </div>
                        <span class="vocab-tag-badge ${tagInfo.cls}">${tagInfo.icon} ${escapeHtml(tagInfo.label)}</span>
                    </div>

                    ${item.fullform ? `
                    <div class="vocab-card-fullform" style="font-size: 13px; font-weight: 700; color: #38bdf8; margin: 4px 0 6px; display: flex; align-items: center; gap: 6px;">
                        <span style="font-size: 9.5px; font-weight: 800; padding: 1px 6px; border-radius: 4px; background: rgba(56, 189, 248, 0.16); border: 1px solid rgba(56, 189, 248, 0.35); text-transform: uppercase;">FULL FORM</span>
                        <span>${escapeHtml(item.fullform)}</span>
                        <i class="ri-volume-up-line vocab-audio-icon" style="font-size: 13px; cursor: pointer; color: #7dd3fc;" onclick="event.stopPropagation(); vocab.speakWord('${escapeJs(item.fullform)}')" title="Nghe phát âm cụm từ đầy đủ"></i>
                    </div>` : ''}

                    ${item.phonetic ? `<div class="vocab-card-phonetic">${escapeHtml(item.phonetic)}</div>` : ''}
                    <div class="vocab-card-meaning">${escapeHtml(item.meaning)}</div>
                    ${item.example ? `<div class="vocab-card-example">${escapeHtml(item.example)}</div>` : ''}
                </div>

                <div class="vocab-card-footer">
                    <span class="vocab-status-check ${item.status === 'mastered' ? 'mastered' : 'learning'}" onclick="vocab.toggleStatus('${item.id}')">
                        <i class="${item.status === 'mastered' ? 'ri-checkbox-circle-fill' : 'ri-time-line'}"></i>
                        ${item.status === 'mastered' ? 'Đã nhớ' : 'Cần ôn'}
                    </span>

                    <div class="vocab-card-actions">
                        <button class="vocab-icon-action ai-tutor-btn" onclick="aiService.openSentenceTutor('${item.id}')" title="AI Gia sư: Luyện đặt câu với từ này">
                            <i class="ri-sparkling-fill" style="color: #60a5fa;"></i>
                        </button>
                        <button class="vocab-icon-action" onclick="vocab.editWord('${item.id}')" title="Sửa">
                            <i class="ri-edit-line"></i>
                        </button>
                        <button class="vocab-icon-action delete" onclick="vocab.deleteWord('${item.id}')" title="Xóa">
                            <i class="ri-delete-bin-line"></i>
                        </button>
                    </div>
                </div>
            </div>
            `;
        }).join('');
    },

    switchView: (view) => {
        vocab.currentView = view;
        const listView = document.getElementById('vocab-grid-view');
        const filterBar = document.getElementById('vocab-filter-bar');
        const flashcardView = document.getElementById('vocab-flashcard-view');
        const quizView = document.getElementById('vocab-quiz-view');
        const tabList = document.getElementById('tab-vocab-list');
        const tabFc = document.getElementById('tab-vocab-flashcard');
        const tabQuiz = document.getElementById('tab-vocab-quiz');

        [tabList, tabFc, tabQuiz].forEach(t => t && t.classList.remove('active'));

        if (view === 'list') {
            if (listView) listView.style.display = 'block';
            if (filterBar) filterBar.style.display = 'flex';
            if (flashcardView) flashcardView.style.display = 'none';
            if (quizView) quizView.style.display = 'none';
            if (tabList) tabList.classList.add('active');
            vocab.renderGrid();
        } else if (view === 'flashcard') {
            if (listView) listView.style.display = 'none';
            if (filterBar) filterBar.style.display = 'none';
            if (flashcardView) flashcardView.style.display = 'block';
            if (quizView) quizView.style.display = 'none';
            if (tabFc) tabFc.classList.add('active');
            vocab.initDeck();
        } else if (view === 'quiz') {
            if (listView) listView.style.display = 'none';
            if (filterBar) filterBar.style.display = 'none';
            if (flashcardView) flashcardView.style.display = 'none';
            if (quizView) quizView.style.display = 'block';
            if (tabQuiz) tabQuiz.classList.add('active');
        }
    },

    setTagFilter: (tag, btn) => {
        vocab.activeTag = tag;
        document.querySelectorAll('.tag-filter-btn').forEach(b => b.classList.remove('active'));
        if (btn) btn.classList.add('active');
        vocab.renderGrid();
    },

    filterWords: () => {
        const input = document.getElementById('vocab-search-input');
        vocab.searchQuery = input ? input.value.trim() : '';
        vocab.renderGrid();
    },

    openAddModal: (prefillWord = '') => {
        const modal = document.getElementById('vocab-modal');
        const titleEl = document.getElementById('vocab-modal-title');
        const idInput = document.getElementById('vocab-edit-id');
        const wordInput = document.getElementById('vocab-input-word');
        const fullformInput = document.getElementById('vocab-input-fullform');
        const phoneticInput = document.getElementById('vocab-input-phonetic');
        const meaningInput = document.getElementById('vocab-input-meaning');
        const exampleInput = document.getElementById('vocab-input-example');
        const tagInput = document.getElementById('vocab-input-tag');

        titleEl.innerHTML = '<i class="ri-book-2-line"></i> Thêm từ vựng mới';
        idInput.value = '';
        const isAcronymCheck = document.getElementById('vocab-is-acronym');
        if (isAcronymCheck) isAcronymCheck.checked = false;
        vocab.toggleAcronymMode(false);

        const acronymInput = document.getElementById('vocab-input-acronym');
        if (acronymInput) acronymInput.value = '';
        wordInput.value = prefillWord;
        if (fullformInput) fullformInput.value = '';
        phoneticInput.value = '';
        meaningInput.value = '';
        exampleInput.value = '';
        tagInput.value = 'TechCommon';

        modal.style.display = 'flex';
        setTimeout(() => {
            if (prefillWord) {
                meaningInput.focus();
            } else {
                wordInput.focus();
            }
        }, 50);
    },

    toggleAcronymMode: (isAcronym) => {
        const groupAcronym = document.getElementById('vocab-group-acronym');
        const labelWord = document.getElementById('vocab-label-word');
        const inputWord = document.getElementById('vocab-input-word');
        const inputAcronym = document.getElementById('vocab-input-acronym');
        const tagSelect = document.getElementById('vocab-input-tag');

        if (isAcronym) {
            if (groupAcronym) groupAcronym.style.display = 'block';
            if (labelWord) labelWord.innerHTML = 'Dạng đầy đủ tiếng Anh (Full Form) <span class="required" style="color: #ef4444;">*</span>';
            if (inputWord) inputWord.placeholder = 'Ví dụ: Media Head Unit, Electronic Control Unit...';
            if (tagSelect) tagSelect.value = 'Acronym';
            if (inputAcronym) inputAcronym.focus();
        } else {
            if (groupAcronym) groupAcronym.style.display = 'none';
            if (labelWord) labelWord.innerHTML = 'Từ tiếng Anh <span class="required" style="color: #ef4444;">*</span>';
            if (inputWord) inputWord.placeholder = 'Ví dụ: Marketing, Include, Attract, Resilience...';
            if (tagSelect && tagSelect.value === 'Acronym') tagSelect.value = 'TechCommon';
            if (inputWord) inputWord.focus();
        }
    },

    editWord: (id) => {
        const item = vocab.items.find(i => i.id === id);
        if (!item) return;

        const modal = document.getElementById('vocab-modal');
        const titleEl = document.getElementById('vocab-modal-title');
        const idInput = document.getElementById('vocab-edit-id');
        const isAcronymCheck = document.getElementById('vocab-is-acronym');
        const acronymInput = document.getElementById('vocab-input-acronym');
        const wordInput = document.getElementById('vocab-input-word');
        const fullformInput = document.getElementById('vocab-input-fullform');
        const phoneticInput = document.getElementById('vocab-input-phonetic');
        const meaningInput = document.getElementById('vocab-input-meaning');
        const exampleInput = document.getElementById('vocab-input-example');
        const tagInput = document.getElementById('vocab-input-tag');

        titleEl.innerHTML = '<i class="ri-edit-line"></i> Chỉnh sửa từ vựng';
        idInput.value = item.id;

        const isAcronym = item.tag === 'Acronym' || !!item.fullform;
        if (isAcronymCheck) isAcronymCheck.checked = isAcronym;
        vocab.toggleAcronymMode(isAcronym);

        if (isAcronym) {
            if (acronymInput) acronymInput.value = item.word;
            wordInput.value = item.fullform || item.word;
        } else {
            if (acronymInput) acronymInput.value = '';
            wordInput.value = item.word;
        }

        if (fullformInput) fullformInput.value = item.fullform || '';
        phoneticInput.value = item.phonetic || '';
        meaningInput.value = item.meaning;
        exampleInput.value = item.example || '';
        tagInput.value = item.tag || (isAcronym ? 'Acronym' : 'TechCommon');

        modal.style.display = 'flex';
        if (isAcronym && acronymInput) acronymInput.focus();
        else wordInput.focus();
    },

    closeModal: () => {
        document.getElementById('vocab-modal').style.display = 'none';
    },

    handleFormSubmit: (e) => {
        e.preventDefault();
        const id = document.getElementById('vocab-edit-id').value;
        const isAcronym = document.getElementById('vocab-is-acronym')?.checked ?? false;
        
        let word = '';
        let fullform = '';
        if (isAcronym) {
            word = (document.getElementById('vocab-input-acronym')?.value || '').trim();
            fullform = document.getElementById('vocab-input-word').value.trim();
            if (!word) {
                showToast('⚠️ Vui lòng nhập từ viết tắt.');
                document.getElementById('vocab-input-acronym')?.focus();
                return;
            }
        } else {
            word = document.getElementById('vocab-input-word').value.trim();
            fullform = '';
        }

        let phonetic = document.getElementById('vocab-input-phonetic').value.trim();
        const meaning = document.getElementById('vocab-input-meaning').value.trim();
        const example = document.getElementById('vocab-input-example').value.trim();
        let tag = document.getElementById('vocab-input-tag').value;

        if (!word || !meaning) return;

        if (isAcronym && !phonetic) {
            phonetic = getAcronymLetterIPA(word);
        }
        if (isAcronym && tag !== 'Acronym') {
            tag = 'Acronym';
        }

        if (id) {
            // Edit existing
            const item = vocab.items.find(i => i.id === id);
            if (item) {
                item.word = word;
                item.fullform = fullform;
                item.phonetic = phonetic;
                item.meaning = meaning;
                item.example = example;
                item.tag = tag;
                showToast(`Đã cập nhật từ "${word}"!`);
                vocab.save(item);
            }
        } else {
            // Add new
            const newItem = {
                id: 'v_' + generateId(),
                word,
                fullform,
                phonetic,
                meaning,
                example,
                tag,
                status: 'learning',
                createdAt: Date.now()
            };
            vocab.items.unshift(newItem);
            showToast(`⭐ Đã thêm "${word}" vào Kho từ vựng!`);
            vocab.save(newItem);
        }

        vocab.closeModal();
        vocab.renderGrid();
        if (vocab.currentView === 'flashcard') {
            vocab.initDeck();
        }
    },

    // --- BULK IMPORT (QUIZLET STYLE) ---
    _currentImportList: [],

    openImportModal: () => {
        const modal = document.getElementById('vocab-import-modal');
        if (!modal) return;
        const textInput = document.getElementById('import-raw-text');
        if (textInput) textInput.value = '';
        vocab._currentImportList = [];
        vocab.updateImportPreview();
        modal.style.display = 'flex';
        setTimeout(() => {
            if (textInput) textInput.focus();
        }, 60);
    },

    closeImportModal: () => {
        const modal = document.getElementById('vocab-import-modal');
        if (modal) modal.style.display = 'none';
        vocab._currentImportList = [];
    },

    pasteSampleImport: () => {
        const isAcronymMode = document.getElementById('import-is-acronym-mode')?.checked ?? false;
        let sample = '';
        if (isAcronymMode) {
            sample = [
                'MHU - Media Head Unit - /ˌem.eɪtʃˈjuː/ - Đầu phát đa phương tiện trên ô tô',
                'ECU - Electronic Control Unit - Hộp điều khiển điện tử cơ điện',
                'OTA - Over-The-Air - Cập nhật phần mềm ô tô không dây',
                'API - Application Programming Interface - Giao diện lập trình ứng dụng',
                'CAN - Controller Area Network - Mạng giao tiếp vi điều khiển trên ô tô'
            ].join('\n');
        } else {
            sample = [
                'Marketing - /\'mɑ:kɪtɪŋ/ (n)- Ngành tiếp thị, chiến lược thị trường.',
                'Attract - /ə\'trækt/ (v) - Hấp dẫn, lôi cuốn, thu hút khách hàng.',
                'Consume - /kən\'sju:m/ (v)- Tiêu thụ, tiêu dùng.',
                'Include /ɪnˈkluːd/ - Bao gồm, chứa đựng',
                'Resilience - [rɪˈzɪl.jəns] - Khả năng phục hồi nhanh khi gặp sự cố',
                'Microcontroller - Vi điều khiển tích hợp vi xử lý và bộ nhớ'
            ].join('\n');
        }
        const textInput = document.getElementById('import-raw-text');
        if (textInput) textInput.value = sample;
        vocab.updateImportPreview();
    },

    generateAIPhoneticsForImport: async () => {
        if (!vocab._currentImportList || vocab._currentImportList.length === 0) {
            showToast('⚠️ Vui lòng dán danh sách từ vựng trước khi tạo phiên âm.');
            return;
        }

        const wordsToLookup = vocab._currentImportList.filter(i => !i.phonetic).map(i => i.word);
        if (wordsToLookup.length === 0) {
            showToast('✅ Toàn bộ từ vựng trong danh sách đã có phiên âm IPA!');
            return;
        }

        const btn = document.getElementById('btn-import-ai-ipa');
        const originalBtnHtml = btn ? btn.innerHTML : '';
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Đang tạo IPA...';
        }

        try {
            const phoneticsMap = await aiService.generateBatchPhonetics(wordsToLookup);
            let updatedCount = 0;

            vocab._currentImportList.forEach(item => {
                if (!item.phonetic) {
                    const foundKey = Object.keys(phoneticsMap).find(k => k.toLowerCase() === item.word.toLowerCase());
                    if (foundKey && phoneticsMap[foundKey]) {
                        item.phonetic = phoneticsMap[foundKey];
                        updatedCount++;
                    }
                }
            });

            vocab.renderImportPreviewTable();
            showToast(`✨ Gemini AI đã tạo phiên âm IPA cho ${updatedCount} từ vựng!`);
        } catch (err) {
            console.error('AI Phonetics Error:', err);
            showToast(`❌ Lỗi tạo phiên âm: ${err.message}`);
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = originalBtnHtml;
            }
        }
    },

    updateImportPreview: () => {
        const raw = document.getElementById('import-raw-text')?.value || '';
        const termSep = document.getElementById('import-term-sep')?.value || 'auto';
        const rowSep = document.getElementById('import-row-sep')?.value || 'newline';
        const defaultTag = document.getElementById('import-default-tag')?.value || 'auto';
        const isAcronymMode = document.getElementById('import-is-acronym-mode')?.checked ?? false;

        const parsed = parseQuizletVocabText(raw, termSep, rowSep, defaultTag, isAcronymMode);
        vocab._currentImportList = parsed;

        const countEl = document.getElementById('import-detected-count');
        const submitBtn = document.getElementById('btn-submit-import');

        if (countEl) countEl.textContent = `${parsed.length} thẻ được phát hiện`;
        if (submitBtn) {
            submitBtn.disabled = parsed.length === 0;
            submitBtn.innerHTML = `<i class="ri-download-2-line"></i> Nhập ${parsed.length} từ vào kho`;
        }

        vocab.renderImportPreviewTable();
    },

    renderImportPreviewTable: () => {
        const tableBox = document.getElementById('import-preview-table-box');
        if (!tableBox) return;

        const parsed = vocab._currentImportList || [];
        const isAcronymMode = document.getElementById('import-is-acronym-mode')?.checked ?? false;

        if (parsed.length === 0) {
            tableBox.innerHTML = `
                <div style="text-align: center; padding: 24px; color: var(--text-placeholder); font-size: 13px;">
                    Chưa có dữ liệu. Dán danh sách từ hoặc bấm "Dán mẫu thử" ở trên để xem trước.
                </div>
            `;
            return;
        }

        if (isAcronymMode) {
            tableBox.innerHTML = `
                <table class="import-preview-table">
                    <thead>
                        <tr>
                            <th style="width: 32px;">#</th>
                            <th>Từ viết tắt (Acronym)</th>
                            <th>Dạng đầy đủ (Full Form)</th>
                            <th>Phiên âm IPA</th>
                            <th>Nghĩa tiếng Việt</th>
                            <th>Chủ đề</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${parsed.map((item, idx) => {
                            const tagInfo = vocab.getTagInfo(item.tag);
                            return `
                            <tr>
                                <td style="color: var(--text-muted);">${idx + 1}</td>
                                <td style="font-weight: 800; color: #38bdf8; font-size: 14px;">${escapeHtml(item.word)}</td>
                                <td style="font-weight: 600; color: #f8fafc;">${escapeHtml(item.fullform || '-')}</td>
                                <td>
                                    ${item.phonetic 
                                        ? `<span style="font-family: monospace; color: #34d399; font-weight: 600; background: rgba(52, 211, 153, 0.12); padding: 2px 6px; border-radius: 4px; border: 1px solid rgba(52, 211, 153, 0.28); font-size: 12px;">${escapeHtml(item.phonetic)}</span>` 
                                        : `<span style="color: var(--text-muted); font-size: 11.5px; font-style: italic;">Chưa có</span>`}
                                </td>
                                <td>${escapeHtml(item.meaning)}</td>
                                <td><span class="vocab-tag-badge ${tagInfo.cls}">${tagInfo.icon} ${escapeHtml(tagInfo.label)}</span></td>
                            </tr>
                            `;
                        }).join('')}
                    </tbody>
                </table>
            `;
        } else {
            // Từ vựng thông thường: KHÔNG hiển thị cột Full Form
            tableBox.innerHTML = `
                <table class="import-preview-table">
                    <thead>
                        <tr>
                            <th style="width: 32px;">#</th>
                            <th>Từ tiếng Anh</th>
                            <th>Phiên âm IPA</th>
                            <th>Nghĩa tiếng Việt</th>
                            <th>Chủ đề</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${parsed.map((item, idx) => {
                            const tagInfo = vocab.getTagInfo(item.tag);
                            return `
                            <tr>
                                <td style="color: var(--text-muted);">${idx + 1}</td>
                                <td style="font-weight: 700; color: #f8fafc;">${escapeHtml(item.word)}</td>
                                <td>
                                    ${item.phonetic 
                                        ? `<span style="font-family: monospace; color: #34d399; font-weight: 600; background: rgba(52, 211, 153, 0.12); padding: 2px 6px; border-radius: 4px; border: 1px solid rgba(52, 211, 153, 0.28); font-size: 12px;">${escapeHtml(item.phonetic)}</span>` 
                                        : `<span style="color: var(--text-muted); font-size: 11.5px; font-style: italic;">Chưa có</span>`}
                                </td>
                                <td>${escapeHtml(item.meaning)}</td>
                                <td><span class="vocab-tag-badge ${tagInfo.cls}">${tagInfo.icon} ${escapeHtml(tagInfo.label)}</span></td>
                            </tr>
                            `;
                        }).join('')}
                    </tbody>
                </table>
            `;
        }
    },

    submitBulkImport: async () => {
        let parsed = vocab._currentImportList;
        if (!parsed || parsed.length === 0) {
            const raw = document.getElementById('import-raw-text')?.value || '';
            const termSep = document.getElementById('import-term-sep')?.value || 'auto';
            const rowSep = document.getElementById('import-row-sep')?.value || 'newline';
            const defaultTag = document.getElementById('import-default-tag')?.value || 'auto';
            parsed = parseQuizletVocabText(raw, termSep, rowSep, defaultTag);
        }

        if (parsed.length === 0) {
            showToast('⚠️ Không tìm thấy từ vựng hợp lệ để nhập.');
            return;
        }

        // Tự động tạo phiên âm IPA bằng AI nếu được chọn và có API key
        const autoAiIpa = document.getElementById('import-auto-ai-ipa')?.checked ?? false;
        if (autoAiIpa && typeof aiService !== 'undefined' && aiService.hasKey()) {
            const missingIpaWords = parsed.filter(i => !i.phonetic).map(i => i.word);
            if (missingIpaWords.length > 0) {
                const submitBtn = document.getElementById('btn-submit-import');
                if (submitBtn) {
                    submitBtn.disabled = true;
                    submitBtn.innerHTML = '<i class="ri-loader-4-line ri-spin"></i> Đang tạo IPA bằng AI...';
                }
                try {
                    const pMap = await aiService.generateBatchPhonetics(missingIpaWords);
                    parsed.forEach(item => {
                        if (!item.phonetic) {
                            const foundKey = Object.keys(pMap).find(k => k.toLowerCase() === item.word.toLowerCase());
                            if (foundKey && pMap[foundKey]) item.phonetic = pMap[foundKey];
                        }
                    });
                } catch (e) {}
            }
        }

        const skipDuplicates = document.getElementById('import-skip-duplicates')?.checked ?? true;
        let addedCount = 0;
        let skippedCount = 0;
        const existingWords = new Set(vocab.items.map(i => (i.word || '').toLowerCase().trim()));
        const newItems = [];

        parsed.forEach(p => {
            const cleanWord = p.word.trim();
            if (skipDuplicates && existingWords.has(cleanWord.toLowerCase())) {
                skippedCount++;
                return;
            }
            existingWords.add(cleanWord.toLowerCase());
            const newItem = {
                id: 'v_' + generateId(),
                word: cleanWord,
                fullform: p.fullform || '',
                phonetic: p.phonetic || '',
                meaning: p.meaning || '',
                example: p.example || '',
                tag: p.tag || 'TechCommon',
                status: 'learning',
                user: appState.currentUser || 'school',
                createdAt: Date.now()
            };
            newItems.push(newItem);
            addedCount++;
        });

        if (newItems.length > 0) {
            vocab.items.unshift(...newItems);
            vocab.save();
            vocab.renderGrid();
            if (vocab.currentView === 'flashcard') {
                vocab.initDeck();
            }
        }

        vocab.closeImportModal();
        const msg = skippedCount > 0
            ? `🎉 Đã nhập ${addedCount} từ vựng mới (Bỏ qua ${skippedCount} từ trùng lặp)!`
            : `🎉 Đã nhập thành công toàn bộ ${addedCount} từ vựng mới vào kho!`;
        showToast(msg);
    },

    deleteWord: (id) => {
        const item = vocab.items.find(i => i.id === id);
        if (!item) return;
        if (confirm(`Bạn có chắc muốn xóa từ "${item.word}"?`)) {
            vocab.items = vocab.items.filter(i => i.id !== id);
            if (db) {
                db.collection('vocab_items').doc(id).delete().catch(err => console.warn('Vocab delete cloud error:', err));
            }
            vocab.save();
            vocab.renderGrid();
            if (vocab.currentView === 'flashcard') {
                vocab.initDeck();
            }
            showToast(`Đã xóa từ "${item.word}"`);
        }
    },

    toggleStatus: (id) => {
        const item = vocab.items.find(i => i.id === id);
        if (!item) return;
        item.status = item.status === 'mastered' ? 'learning' : 'mastered';
        vocab.save(item);
        vocab.renderGrid();
    },

    _audioEl: null,
    _audioToken: 0,
    _audioFallbackTimer: null,
    _audioBlobCache: new Map(),
    _audioInFlight: new Map(),

    _getAudioEl: () => {
        if (!vocab._audioEl) {
            const el = new Audio();
            el.setAttribute('playsinline', '');
            el.playsInline = true;
            el.preload = 'auto';
            vocab._audioEl = el;
        }
        return vocab._audioEl;
    },

    prefetchWord: (rawText) => {
        const cleanWord = String(rawText || '').replace(/[/\\|]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (!cleanWord || location.protocol === 'file:') return Promise.resolve(null);
        const key = cleanWord.toLowerCase();
        if (vocab._audioBlobCache.has(key)) return Promise.resolve(vocab._audioBlobCache.get(key));
        if (vocab._audioInFlight.has(key)) return vocab._audioInFlight.get(key);

        const ttsPath = `/api/tts?tl=en&q=${encodeURIComponent(cleanWord)}`;
        const task = (async () => {
            try {
                let diskCache = null;
                if ('caches' in window) {
                    try {
                        diskCache = await caches.open('school-tts-cache-v1');
                        const cached = await diskCache.match(ttsPath);
                        if (cached && cached.ok) {
                            const blob = await cached.blob();
                            if (blob && blob.size > 64) {
                                const url = URL.createObjectURL(blob);
                                vocab._audioBlobCache.set(key, url);
                                return url;
                            }
                        }
                    } catch (e) {}
                }
                if (!navigator.onLine) return null;
                const res = await fetch(ttsPath, { credentials: 'same-origin' });
                if (!res || !res.ok) return null;
                const ct = (res.headers.get('content-type') || '').toLowerCase();
                if (!ct.includes('audio') && !ct.includes('mpeg') && !ct.includes('octet-stream')) return null;
                if (diskCache) {
                    try { diskCache.put(ttsPath, res.clone()).catch(() => {}); } catch (e) {}
                }
                const blob = await res.blob();
                if (!blob || blob.size <= 64) return null;
                if (vocab._audioBlobCache.size >= 100) {
                    const oldest = vocab._audioBlobCache.keys().next().value;
                    if (oldest !== undefined) {
                        const oldUrl = vocab._audioBlobCache.get(oldest);
                        vocab._audioBlobCache.delete(oldest);
                        try { URL.revokeObjectURL(oldUrl); } catch (e) {}
                    }
                }
                const url = URL.createObjectURL(blob);
                vocab._audioBlobCache.set(key, url);
                return url;
            } catch (e) {
                return null;
            } finally {
                vocab._audioInFlight.delete(key);
            }
        })();
        vocab._audioInFlight.set(key, task);
        return task;
    },

    speakWord: (text) => {
        const targetText = text || (vocab.flashcardDeck[vocab.flashcardIndex] ? vocab.flashcardDeck[vocab.flashcardIndex].word : '');
        if (!targetText) return;
        const cleanWord = targetText.replace(/[/\\|]+/g, ' ').replace(/\s+/g, ' ').trim();
        if (!cleanWord) return;

        if ('audioSession' in navigator) {
            try { navigator.audioSession.type = 'playback'; } catch (e) {}
        }

        const token = ++vocab._audioToken;
        if (vocab._audioFallbackTimer) {
            clearTimeout(vocab._audioFallbackTimer);
            vocab._audioFallbackTimer = null;
        }

        const audio = vocab._getAudioEl();
        try {
            audio.onended = null;
            audio.onerror = null;
            audio.onplaying = null;
            audio.onloadedmetadata = null;
            audio.pause();
        } catch (e) {}
        if ('speechSynthesis' in window) {
            try { window.speechSynthesis.cancel(); } catch (e) {}
        }

        const key = cleanWord.toLowerCase();
        const cachedBlobUrl = vocab._audioBlobCache.get(key);
        const ttsPath = `/api/tts?tl=en&q=${encodeURIComponent(cleanWord)}`;

        const playSrc = (srcUrl, isBlob) => {
            if (token !== vocab._audioToken) return;
            let absoluteUrl = srcUrl;
            if (!isBlob) {
                try { absoluteUrl = new URL(srcUrl, window.location.href).href; } catch (e) {}
            }

            let settled = false;
            const clearTimer = () => {
                if (vocab._audioFallbackTimer) {
                    clearTimeout(vocab._audioFallbackTimer);
                    vocab._audioFallbackTimer = null;
                }
            };
            const fallback = () => {
                if (settled || token !== vocab._audioToken) return;
                settled = true;
                clearTimer();
                if (isBlob) vocab._audioBlobCache.delete(key);
                try { audio.pause(); } catch (e) {}
                vocab.speakWithWebSpeech(cleanWord);
            };

            audio.muted = false;
            audio.volume = 1.0;
            audio.defaultPlaybackRate = 0.95;
            audio.playbackRate = 0.95;
            audio.onloadedmetadata = () => {
                if (token !== vocab._audioToken) return;
                try { audio.playbackRate = 0.95; } catch (e) {}
            };
            audio.onplaying = () => {
                if (token !== vocab._audioToken) return;
                clearTimer();
                try { audio.playbackRate = 0.95; } catch (e) {}
            };
            audio.onended = () => {
                if (token !== vocab._audioToken) return;
                settled = true;
                clearTimer();
            };
            audio.onerror = fallback;

            try {
                if (audio.src === absoluteUrl && audio.readyState >= 2 && !audio.error) {
                    audio.currentTime = 0;
                } else {
                    audio.src = srcUrl;
                }
                if (!isBlob) {
                    vocab._audioFallbackTimer = setTimeout(fallback, 3500);
                }
                const p = audio.play();
                if (p !== undefined) {
                    p.catch((err) => {
                        if (token !== vocab._audioToken) return;
                        if (err && err.name === 'AbortError') return;
                        fallback();
                    });
                }
            } catch (e) {
                fallback();
            }
        };

        if (cachedBlobUrl) {
            playSrc(cachedBlobUrl, true);
            return;
        }

        // Ưu tiên 1: Stream MP3 qua /api/tts + lưu cache ngầm cho các lần bấm sau
        if (navigator.onLine && location.protocol !== 'file:') {
            playSrc(ttsPath, false);
            setTimeout(() => {
                if (!vocab._audioBlobCache.has(key)) vocab.prefetchWord(cleanWord);
            }, 250);
            return;
        }

        // Ưu tiên 2: Fallback Web Speech API khi ngoại tuyến
        vocab.speakWithWebSpeech(cleanWord);
    },

    speakWithWebSpeech: (text) => {
        if ('speechSynthesis' in window) {
            try {
                window.speechSynthesis.cancel();
                window.speechSynthesis.resume();
                window.__currentUtterance = new SpeechSynthesisUtterance(text);
                window.__currentUtterance.lang = 'en-US';
                window.__currentUtterance.rate = 0.9;
                window.__currentUtterance.onend = () => { window.__currentUtterance = null; };
                window.speechSynthesis.speak(window.__currentUtterance);
            } catch (e) {
                console.warn('SpeechSynthesis err:', e);
            }
        } else {
            showToast('Trình duyệt không hỗ trợ phát âm.');
        }
    },

    // --- FLASHCARD METHODS ---
    studyScope: 'all', // 'all' (Học full từ) | 'learning' (Chỉ từ chưa nhớ)

    setStudyScope: (scope) => {
        vocab.studyScope = scope === 'learning' ? 'learning' : 'all';
        vocab.initDeck();
        showToast(vocab.studyScope === 'learning'
            ? `🔄 Chế độ chỉ học Từ chưa nhớ (${vocab.flashcardDeck.length} từ)`
            : `📚 Chế độ Học Full từ (${vocab.flashcardDeck.length} từ)`);
    },

    initDeck: () => {
        let baseDeck;
        if (vocab.currentTagFilter && vocab.currentTagFilter !== 'all') {
            baseDeck = vocab.items.filter(i => i.tag === vocab.currentTagFilter || (vocab.currentTagFilter === 'Acronym' && (i.tag === 'Acronym' || i.fullform)));
        } else {
            baseDeck = [...vocab.items];
        }

        const totalCount = baseDeck.length;
        const learningCount = baseDeck.filter(i => i.status !== 'mastered').length;
        const btnAll = document.getElementById('fc-scope-all');
        const btnLearning = document.getElementById('fc-scope-learning');
        if (btnAll) {
            btnAll.classList.toggle('active', vocab.studyScope === 'all');
            btnAll.textContent = `📚 Học Full từ (${totalCount})`;
        }
        if (btnLearning) {
            btnLearning.classList.toggle('active', vocab.studyScope === 'learning');
            btnLearning.textContent = `🔄 Chỉ từ chưa nhớ (${learningCount})`;
        }

        vocab.flashcardDeck = vocab.studyScope === 'learning'
            ? baseDeck.filter(i => i.status !== 'mastered')
            : baseDeck;
        if (vocab.flashcardIndex >= vocab.flashcardDeck.length) {
            vocab.flashcardIndex = 0;
        }
        vocab.renderFlashcard();
    },

    renderFlashcard: () => {
        const card = document.getElementById('flashcard-card');
        if (card) card.classList.remove('flipped');

        if (vocab.flashcardDeck.length === 0) {
            const frontWord = document.getElementById('fc-front-word');
            const frontPhonetic = document.getElementById('fc-front-phonetic');
            const backMeaning = document.getElementById('fc-back-meaning');
            const isDoneLearning = vocab.studyScope === 'learning' && vocab.items.length > 0;
            if (frontWord) frontWord.textContent = isDoneLearning ? '🎉 Đã thuộc hết!' : 'Trống';
            if (frontPhonetic) frontPhonetic.textContent = isDoneLearning ? 'Chuyển sang "Học Full từ" để ôn lại tất cả' : '';
            if (backMeaning) backMeaning.textContent = isDoneLearning ? 'Bạn đã nhớ toàn bộ từ trong danh sách này!' : 'Chưa có từ vựng nào trong kho.';
            document.getElementById('flashcard-counter').textContent = '0 / 0';
            document.getElementById('flashcard-progress-fill').style.width = '0%';
            return;
        }

        const item = vocab.flashcardDeck[vocab.flashcardIndex];
        const total = vocab.flashcardDeck.length;
        const current = vocab.flashcardIndex + 1;

        const tagInfo = vocab.getTagInfo(item.tag);
        document.getElementById('fc-front-tag').textContent = `${tagInfo.icon} ${tagInfo.label}`;
        document.getElementById('fc-front-word').textContent = item.word;

        // Xử lý hiển thị Flashcard theo yêu cầu:
        // Với từ viết tắt: chữ viết tắt ở TRÊN (fc-front-word), chữ đầy đủ ở DƯỚI (fc-front-fullform), mặt sau là phiên âm và nghĩa
        const isAcronym = item.tag === 'Acronym' || !!item.fullform;
        const frontFullformBox = document.getElementById('fc-front-fullform-box');
        const frontFullformText = document.getElementById('fc-front-fullform');
        const frontPhoneticRow = document.getElementById('fc-front-phonetic-row');

        if (isAcronym && item.fullform) {
            if (frontFullformBox) frontFullformBox.style.display = 'block';
            if (frontFullformText) frontFullformText.textContent = item.fullform;
            if (frontPhoneticRow) frontPhoneticRow.style.display = 'none';
        } else {
            if (frontFullformBox) frontFullformBox.style.display = 'none';
            if (frontPhoneticRow) frontPhoneticRow.style.display = 'flex';
            document.getElementById('fc-front-phonetic').textContent = item.phonetic || '';
        }

        // Mặt sau: Hiển thị Phiên âm IPA và Nghĩa tiếng Việt
        document.getElementById('fc-back-tag').textContent = (item.status === 'mastered' ? '✅ Đã thuộc' : '⏳ Cần ôn');
        const backIpaBox = document.getElementById('fc-back-ipa-box');
        const backPhonetic = document.getElementById('fc-back-phonetic');
        if (backIpaBox && backPhonetic) {
            if (item.phonetic) {
                backIpaBox.style.display = 'flex';
                backPhonetic.textContent = item.phonetic;
            } else {
                backIpaBox.style.display = 'none';
            }
        }

        document.getElementById('fc-back-meaning').textContent = item.meaning;
        document.getElementById('fc-back-example').textContent = item.example ? `"${item.example}"` : 'Chưa có câu ví dụ';

        document.getElementById('flashcard-counter').textContent = `Thẻ ${current} / ${total}`;

        // Tải trước âm thanh thẻ hiện tại + thẻ tiếp theo để phát ngay 0ms delay
        if (typeof vocab.prefetchWord === 'function') {
            if (item.word) vocab.prefetchWord(item.word);
            if (item.fullform) vocab.prefetchWord(item.fullform);
            if (item.example) vocab.prefetchWord(item.example);
            if (total > 1) {
                const nextItem = vocab.flashcardDeck[(vocab.flashcardIndex + 1) % total];
                if (nextItem && nextItem.word) vocab.prefetchWord(nextItem.word);
            }
        }
        document.getElementById('flashcard-progress-fill').style.width = `${(current / total) * 100}%`;
    },

    speakCurrentFullform: () => {
        if (vocab.flashcardDeck.length === 0) return;
        const item = vocab.flashcardDeck[vocab.flashcardIndex];
        if (item && item.fullform) {
            vocab.speakWord(item.fullform);
        }
    },

    flipCurrentCard: () => {
        const card = document.getElementById('flashcard-card');
        if (card) card.classList.toggle('flipped');
    },

    nextCard: () => {
        if (vocab.flashcardDeck.length === 0) return;
        vocab.flashcardIndex = (vocab.flashcardIndex + 1) % vocab.flashcardDeck.length;
        vocab.renderFlashcard();
    },

    prevCard: () => {
        if (vocab.flashcardDeck.length === 0) return;
        vocab.flashcardIndex = (vocab.flashcardIndex - 1 + vocab.flashcardDeck.length) % vocab.flashcardDeck.length;
        vocab.renderFlashcard();
    },

    markCard: (isMastered) => {
        if (vocab.flashcardDeck.length === 0) return;
        const currentItem = vocab.flashcardDeck[vocab.flashcardIndex];
        currentItem.status = isMastered ? 'mastered' : 'learning';
        
        // update in main items
        const orig = vocab.items.find(i => i.id === currentItem.id);
        if (orig) orig.status = currentItem.status;
        vocab.save(orig || currentItem);

        if (vocab.studyScope === 'learning' && isMastered) {
            vocab.initDeck();
            if (vocab.flashcardDeck.length === 0) {
                showToast('🎉 Tuyệt vời! Bạn đã nhớ hết tất cả từ chưa thuộc!');
            } else {
                showToast(`✅ Đã nhớ "${currentItem.word}" (còn ${vocab.flashcardDeck.length} từ chưa nhớ)`);
            }
        } else {
            showToast(isMastered ? `✅ Đã đánh dấu "${currentItem.word}" là ĐÃ NHỚ!` : `⏳ Sẽ ôn lại "${currentItem.word}"!`);
            vocab.nextCard();
        }
    },

    shuffleDeck: () => {
        if (vocab.flashcardDeck.length <= 1) return;
        for (let i = vocab.flashcardDeck.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [vocab.flashcardDeck[i], vocab.flashcardDeck[j]] = [vocab.flashcardDeck[j], vocab.flashcardDeck[i]];
        }
        vocab.flashcardIndex = 0;
        vocab.renderFlashcard();
        showToast('🔁 Đã xáo trộn bộ thẻ Flashcard!');
    }
};

// --- FLOATING SELECTION TOOLBAR LOGIC (NOTION STYLE) ---
let lastActiveRange = null;

function initFloatingToolbar() {
    const toolbar = document.getElementById('floating-toolbar');
    const colorBtn = document.getElementById('bubble-color-btn');
    const colorDropdown = document.getElementById('bubble-color-dropdown');
    const typeBtn = document.getElementById('nft-block-type-btn');
    const typeDropdown = document.getElementById('nft-type-dropdown');
    const techBtn = document.getElementById('bubble-tech-btn');
    const techDropdown = document.getElementById('bubble-tech-dropdown');
    const aiBtn = document.getElementById('bubble-ai-btn');
    const aiDropdown = document.getElementById('bubble-ai-dropdown');
    const moreBtn = document.getElementById('bubble-more-btn');
    const moreDropdown = document.getElementById('bubble-more-dropdown');
    const addVocabBtn = document.getElementById('bubble-add-vocab-btn');

    if (!toolbar) return;

    function closeAllFloatingDropdowns() {
        if (typeDropdown) typeDropdown.style.display = 'none';
        if (colorDropdown) colorDropdown.style.display = 'none';
        if (techDropdown) techDropdown.style.display = 'none';
        if (aiDropdown) aiDropdown.style.display = 'none';
        if (moreDropdown) moreDropdown.style.display = 'none';
    }

    // Prevent selection from collapsing when clicking buttons in the toolbar
    toolbar.addEventListener('mousedown', (e) => {
        if (!['INPUT', 'TEXTAREA'].includes(e.target.tagName)) {
            e.preventDefault();
        }
    });

    // Formatting Buttons (Bold, Italic, Underline, etc.)
    toolbar.querySelectorAll('.bubble-btn[data-action]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            const action = btn.getAttribute('data-action');
            if (action === 'codeBlock') {
                closeAllFloatingDropdowns();
                convertSelectionToCodeBlock();
                return;
            }
            executeFormatAction(action);
        });
    });

    // Color Dropdown Toggle
    if (colorBtn && colorDropdown) {
        colorBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const isOpen = colorDropdown.style.display !== 'none';
            closeAllFloatingDropdowns();
            colorDropdown.style.display = isOpen ? 'none' : 'flex';
        });
    }

    // Tech Tag Dropdown Toggle
    if (techBtn && techDropdown) {
        techBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const isOpen = techDropdown.style.display !== 'none';
            closeAllFloatingDropdowns();
            techDropdown.style.display = isOpen ? 'none' : 'flex';
        });
    }

    // AI Actions Dropdown Toggle
    if (aiBtn && aiDropdown) {
        aiBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const isOpen = aiDropdown.style.display !== 'none';
            closeAllFloatingDropdowns();
            aiDropdown.style.display = isOpen ? 'none' : 'flex';
        });
    }

    // More Utilities Dropdown Toggle
    if (moreBtn && moreDropdown) {
        moreBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const isOpen = moreDropdown.style.display !== 'none';
            closeAllFloatingDropdowns();
            moreDropdown.style.display = isOpen ? 'none' : 'flex';
        });
    }

    // Text Colors
    toolbar.querySelectorAll('.color-dot.text-color').forEach(dot => {
        dot.addEventListener('click', (e) => {
            e.preventDefault();
            const color = dot.getAttribute('data-color');
            if (color) {
                applyFormattingToSelection('foreColor', color);
                closeAllFloatingDropdowns();
            }
        });
    });

    // Custom Text Color Input
    const customTextColorInput = document.getElementById('custom-text-color-picker');
    if (customTextColorInput) {
        customTextColorInput.addEventListener('input', (e) => {
            applyFormattingToSelection('foreColor', e.target.value);
        });
        customTextColorInput.addEventListener('change', (e) => {
            applyFormattingToSelection('foreColor', e.target.value);
            closeAllFloatingDropdowns();
        });
    }

    // Background Highlight Colors
    toolbar.querySelectorAll('.color-dot.bg-color').forEach(dot => {
        dot.addEventListener('click', (e) => {
            e.preventDefault();
            const bgcolor = dot.getAttribute('data-bgcolor');
            if (bgcolor) {
                applyFormattingToSelection('hiliteColor', bgcolor);
                closeAllFloatingDropdowns();
            }
        });
    });

    // Custom Background Color Input
    const customBgColorInput = document.getElementById('custom-bg-color-picker');
    if (customBgColorInput) {
        customBgColorInput.addEventListener('input', (e) => {
            applyFormattingToSelection('hiliteColor', e.target.value);
        });
        customBgColorInput.addEventListener('change', (e) => {
            applyFormattingToSelection('hiliteColor', e.target.value);
            closeAllFloatingDropdowns();
        });
    }

    // Block Type Dropdown Toggle
    if (typeBtn && typeDropdown) {
        typeBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const isOpen = typeDropdown.style.display !== 'none';
            closeAllFloatingDropdowns();
            typeDropdown.style.display = isOpen ? 'none' : 'block';
        });
    }

    // Block Type Selection
    if (typeDropdown) {
        typeDropdown.querySelectorAll('.nft-dropdown-item').forEach(item => {
            item.addEventListener('click', (e) => {
                e.preventDefault();
                const newType = item.getAttribute('data-type');
                closeAllFloatingDropdowns();

                if (newType === 'code') {
                    convertSelectionToCodeBlock();
                    return;
                }
                
                // Chuyển đổi hàng loạt nếu đang bôi đen nhiều dòng
                if (selectedBlockWrappers && selectedBlockWrappers.length > 0) {
                    EditorHistory.recordBeforeAction();
                    selectedBlockWrappers.forEach(w => {
                        const cid = w.getAttribute('data-id');
                        if (cid) convertBlockType(cid, newType);
                    });
                    triggerSave();
                    EditorHistory.updateLastSnapshot();
                    return;
                }

                if (activeBlockId) {
                    convertBlockType(activeBlockId, newType);
                }
            });
        });
    }

    let currentSelectedText = '';

    // 1. ADD TO VOCABULARY VAULT (+ Từ vựng)
    if (addVocabBtn) {
        addVocabBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const text = currentSelectedText || (window.getSelection() ? window.getSelection().toString().trim() : '');
            closeAllFloatingDropdowns();
            toolbar.style.display = 'none';
            if (text) {
                vocab.openAddModal(text);
            } else {
                showToast('Vui lòng bôi đen từ cần thêm vào kho từ vựng.');
            }
        });
    }

    // 1.5 CONVERT TO CODE BLOCK (💻 Hiển thị dạng Khối Code)
    const codeBlockBtn = document.getElementById('bubble-code-block-btn');
    if (codeBlockBtn) {
        codeBlockBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeAllFloatingDropdowns();
            toolbar.style.display = 'none';
            convertSelectionToCodeBlock();
        });
    }

    // 1.8 INLINE TECH PILLS (⚡ Node Lệnh / Tech Tag trong dòng)
    toolbar.querySelectorAll('.nft-tech-pill-btn[data-tech-pill]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const pillStyle = btn.getAttribute('data-tech-pill');
            applyTechPillToSelection(pillStyle);
            closeAllFloatingDropdowns();
            toolbar.style.display = 'none';
        });
    });

    // 2. WORD CASE CONVERTERS (UPPERCASE, lowercase, Title Case)
    toolbar.querySelectorAll('.nft-case-btn[data-case]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const caseType = btn.getAttribute('data-case');
            const selectedText = currentSelectedText || (window.getSelection() ? window.getSelection().toString() : '');
            if (!selectedText) return;

            let converted = selectedText;
            if (caseType === 'upper') {
                converted = selectedText.toUpperCase();
            } else if (caseType === 'lower') {
                converted = selectedText.toLowerCase();
            } else if (caseType === 'title') {
                converted = selectedText.replace(/\w\S*/g, (txt) => txt.charAt(0).toUpperCase() + txt.substr(1).toLowerCase());
            }

            document.execCommand('insertText', false, converted);
            showToast('Đã đổi kiểu chữ!');
            triggerSave();
            closeAllFloatingDropdowns();
            toolbar.style.display = 'none';
        });
    });

    // 2.5 REMOVE FORMAT FROM MORE MENU
    const removeFormatItem = document.getElementById('bubble-remove-format-item');
    if (removeFormatItem) {
        removeFormatItem.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            executeFormatAction('removeFormat');
            closeAllFloatingDropdowns();
            toolbar.style.display = 'none';
        });
    }

    // 3. INSERT LINK
    const linkBtn = document.getElementById('bubble-link-btn');
    if (linkBtn) {
        linkBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            closeAllFloatingDropdowns();
            const url = window.prompt('Nhập địa chỉ liên kết (URL):', 'https://');
            if (url && url !== 'https://') {
                document.execCommand('createLink', false, url);
                showToast('Đã gắn liên kết!');
                triggerSave();
            }
            toolbar.style.display = 'none';
        });
    }

    // 4. GOOGLE SEARCH
    const searchGoogleBtn = document.getElementById('bubble-search-google-btn');
    if (searchGoogleBtn) {
        searchGoogleBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const text = currentSelectedText || (window.getSelection() ? window.getSelection().toString().trim() : '');
            closeAllFloatingDropdowns();
            if (text) {
                window.open(`https://www.google.com/search?q=${encodeURIComponent(text)}`, '_blank');
            }
            toolbar.style.display = 'none';
        });
    }

    // Trạng thái chuột đang kéo chọn bôi đen
    let isSelectingWithMouse = false;

    // Check Selection and Position Toolbar
    let selTimeout;
    const checkSelection = () => {
        clearTimeout(selTimeout);
        selTimeout = setTimeout(() => {
            // Không bao giờ hiện toolbar khi người dùng đang bấm giữ chuột kéo bôi đen
            if (isSelectingWithMouse) return;

            const sel = window.getSelection();
            const hasBlocks = selectedBlockWrappers && selectedBlockWrappers.length > 0;
            const hasText = sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.toString().trim().length > 0;

            if (hasBlocks && selectedBlockWrappers.some(w => w.getAttribute('data-type') === 'table')) {
                toolbar.style.display = 'none';
                return;
            }

            if (!hasText && !hasBlocks) {
                toolbar.style.display = 'none';
                closeAllFloatingDropdowns();
                return;
            }

            let text = '';
            let rect = null;
            let inEditor = false;

            if (hasText) {
                text = sel.toString().trim();
                currentSelectedText = text;
                const range = sel.getRangeAt(0);
                lastActiveRange = range.cloneRange();
                let container = range.commonAncestorContainer;
                if (container && container.nodeType === Node.TEXT_NODE) container = container.parentElement;

                if (toolbar.contains(container) || (container && container.closest('#vocab-modal, #search-modal, #settings-modal'))) {
                    return;
                }

                const inTableCell = !!(container && container.closest('th, td'));
                const inTableControls = !!(container && container.closest('.table-floating-toolbar, .col-resizer, .table-corner-resizer, .table-quick-add-col-btn, .table-quick-add-row-btn'));

                if (inTableControls) {
                    toolbar.style.display = 'none';
                    return;
                }

                inEditor = inTableCell || !!(container && container.closest('#editor-container, .page-content, .block-editor, .block-content'));
                rect = range.getBoundingClientRect();

                if (inEditor) {
                    const blockEl = container.closest('.block-wrapper');
                    if (blockEl) {
                        activeBlockId = blockEl.getAttribute('data-id');
                        activeBlockElement = blockEl;
                        if (inTableCell) {
                            updateBlockTypeBadge('table-cell');
                        } else {
                            const blockType = blockEl.getAttribute('data-type') || 'text';
                            updateBlockTypeBadge(blockType);
                        }
                    }
                }
            } else if (hasBlocks) {
                inEditor = true;
                const first = selectedBlockWrappers[0];
                rect = first.getBoundingClientRect();
                activeBlockId = first.getAttribute('data-id');
                activeBlockElement = first;
                const bType = first.getAttribute('data-type') || 'text';
                updateBlockTypeBadge(bType);

                let totalWords = 0;
                let totalChars = 0;
                let combinedText = [];
                selectedBlockWrappers.forEach(w => {
                    const t = w.querySelector('.block-content')?.innerText || '';
                    totalWords += t.split(/\s+/).filter(Boolean).length;
                    totalChars += t.length;
                    combinedText.push(t);
                });
                text = combinedText.join('\n').trim();
                currentSelectedText = text;
                const statsEl = document.getElementById('nft-word-char-count');
                if (statsEl) {
                    statsEl.textContent = `${selectedBlockWrappers.length} dòng • ${totalWords} từ • ${totalChars} ký tự`;
                }
            }

            if (!rect || (rect.width === 0 && rect.height === 0)) {
                toolbar.style.display = 'none';
                return;
            }

            toolbar.style.display = 'flex';
            closeAllFloatingDropdowns();

            const tbWidth = toolbar.offsetWidth || 380;
            const tbHeight = toolbar.offsetHeight || 38;

            // Vị trí dọc (Y): Đặt BÊN TRÊN dòng chữ đang chọn để KHÔNG BAO GIỜ che mất chuột hoặc chữ
            let top = rect.top - tbHeight - 8;
            if (top < 8) {
                // Nếu sát đỉnh màn hình, lật xuống BÊN DƯỚI dòng chữ đang chọn
                top = rect.bottom + 8;
            }
            if (top + tbHeight > window.innerHeight - 8) {
                top = window.innerHeight - tbHeight - 8;
            }
            if (top < 8) top = 8;

            // Vị trí ngang (X): Căn giữa theo vùng chọn
            let left = rect.left + (rect.width / 2) - (tbWidth / 2);
            if (left < 8) left = 8;
            if (left + tbWidth > window.innerWidth - 8) {
                left = window.innerWidth - tbWidth - 8;
            }

            toolbar.style.top = `${top}px`;
            toolbar.style.left = `${left}px`;
        }, 30);
    };

    // Theo dõi trạng thái chuột: Ẩn ngay khi bắt đầu bôi đen, chỉ hiện khi đã nhả chuột (mouseup)
    document.addEventListener('mousedown', (e) => {
        if (toolbar.contains(e.target)) return;
        isSelectingWithMouse = true;
        closeAllFloatingDropdowns();
        toolbar.style.display = 'none';
    });

    document.addEventListener('mouseup', (e) => {
        if (toolbar.contains(e.target)) return;
        isSelectingWithMouse = false;
        checkSelection();
    });

    document.addEventListener('selectionchange', () => {
        // Tuyệt đối không hiện toolbar trong khi chuột đang bấm kéo
        if (isSelectingWithMouse) return;
        checkSelection();
    });

    document.addEventListener('keyup', (e) => {
        checkSelection();
    });

    // Close dropdowns on outside click
    document.addEventListener('mousedown', (e) => {
        if (!toolbar.contains(e.target)) {
            closeAllFloatingDropdowns();
        }
    });
}

function convertSelectionToCodeBlock() {
    const toolbar = document.getElementById('floating-toolbar');
    const typeDropdown = document.getElementById('nft-type-dropdown');
    if (typeDropdown) typeDropdown.style.display = 'none';

    if (selectedBlockWrappers && selectedBlockWrappers.length > 0) {
        mergeWrappersIntoCodeBlock(selectedBlockWrappers);
        return;
    }

    let sel = window.getSelection();
    if ((!sel || sel.rangeCount === 0 || sel.isCollapsed) && lastActiveRange) {
        try {
            sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(lastActiveRange);
        } catch (e) {}
    }

    if (sel && sel.rangeCount > 0 && !sel.isCollapsed && elements.blockEditor) {
        const range = sel.getRangeAt(0);
        const allWrappers = Array.from(elements.blockEditor.querySelectorAll('.block-wrapper'));
        const intersecting = allWrappers.filter(w => {
            const c = w.querySelector('.block-content');
            if (!c) return false;
            try { return range.intersectsNode(c); } catch (e) { return false; }
        });
        if (intersecting.length > 1) {
            mergeWrappersIntoCodeBlock(intersecting);
            return;
        }
        if (intersecting.length === 1) {
            const singleId = intersecting[0].getAttribute('data-id');
            if (toolbar) toolbar.style.display = 'none';
            if (singleId) convertBlockType(singleId, 'code');
            return;
        }
    }

    if (toolbar) toolbar.style.display = 'none';
    if (activeBlockId) {
        convertBlockType(activeBlockId, 'code');
    }
}

function updateBlockTypeBadge(type) {
    const labelEl = document.getElementById('nft-block-label');
    const iconEl = document.getElementById('nft-block-icon');
    if (!labelEl || !iconEl) return;

    const typeConfig = {
        text: { label: 'Text', icon: 'ri-text' },
        h1: { label: 'Heading 1', icon: 'ri-h-1' },
        h2: { label: 'Heading 2', icon: 'ri-h-2' },
        h3: { label: 'Heading 3', icon: 'ri-h-3' },
        toggle: { label: 'Toggle list', icon: 'ri-arrow-right-s-line' },
        'toggle-h1': { label: 'Toggle H1', icon: 'ri-arrow-right-s-line' },
        'toggle-h2': { label: 'Toggle H2', icon: 'ri-arrow-right-s-line' },
        'toggle-h3': { label: 'Toggle H3', icon: 'ri-arrow-right-s-line' },
        bullet: { label: 'Danh sách', icon: 'ri-list-unordered' },
        number: { label: 'Số thứ tự', icon: 'ri-list-ordered' },
        todo: { label: 'To-do', icon: 'ri-checkbox-line' },
        quote: { label: 'Trích dẫn', icon: 'ri-double-quotes-l' },
        code: { label: 'Code', icon: 'ri-code-box-line' },
        math: { label: 'Toán học', icon: 'ri-functions' },
        table: { label: 'Bảng (Table)', icon: 'ri-table-line' },
        'table-cell': { label: 'Ô bảng', icon: 'ri-table-line' }
    };

    const cfg = typeConfig[type] || typeConfig.text;
    labelEl.textContent = cfg.label;
    iconEl.className = cfg.icon;
}

function getBlockTypeName(type) {
    const names = {
        text: 'Text',
        h1: 'Heading 1',
        h2: 'Heading 2',
        h3: 'Heading 3',
        toggle: 'Toggle list',
        'toggle-h1': 'Toggle Heading 1',
        'toggle-h2': 'Toggle Heading 2',
        'toggle-h3': 'Toggle Heading 3',
        bullet: 'Danh sách chấm',
        number: 'Danh sách số',
        todo: 'To-do list',
        quote: 'Trích dẫn',
        code: 'Khối code',
        divider: 'Đường kẻ',
        math: 'Công thức toán (Math)',
        table: 'Bảng (Table)'
    };
    return names[type] || (type ? type.toUpperCase() : 'Khối');
}

function convertBlockType(blockId, newType) {
    let wrapper = null;
    if (blockId) {
        wrapper = document.querySelector(`.block-wrapper[data-id="${blockId}"]`);
    }
    if (!wrapper && activeBlockElement) {
        wrapper = activeBlockElement.closest('.block-wrapper');
    }
    if (!wrapper) {
        const sel = window.getSelection();
        if (sel && sel.rangeCount) {
            let container = sel.getRangeAt(0).commonAncestorContainer;
            if (container.nodeType === Node.TEXT_NODE) container = container.parentElement;
            wrapper = container.closest('.block-wrapper');
        }
    }
    if (!wrapper) return;
    
    // Tránh vô tình đổi loại khối phá hỏng bảng khi người dùng đang thao tác trong ô bảng
    if (wrapper.getAttribute('data-type') === 'table') {
        showToast('ℹ️ Để đổi định dạng khối, vui lòng chọn các dòng văn bản ngoài bảng.');
        const typeDropdown = document.getElementById('nft-type-dropdown');
        if (typeDropdown) typeDropdown.style.display = 'none';
        return;
    }

    const contentEl = wrapper.querySelector('.block-content');
    if (!contentEl) return;
    
    EditorHistory.recordBeforeAction();
    const oldType = wrapper.getAttribute('data-type') || '';
    const wasToggle = oldType.startsWith('toggle');
    const isNewToggle = newType.startsWith('toggle');

    setBlockType(contentEl, newType);

    // Nếu chuyển sang khối đặc biệt (bảng, code, math, embed...) ở cuối trang, tự động tạo dòng văn bản bên dưới
    if (['table', 'code', 'math', 'image', 'divider', 'embed'].includes(newType) && !wrapper.nextElementSibling) {
        const indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
        const newWrapper = createBlockElement('text', '', generateId(), indent);
        wrapper.parentNode.insertBefore(newWrapper, wrapper.nextSibling);
    }

    // Nếu chuyển từ Toggle sang khối thường, hiển thị lại các khối con trước đó bị ẩn
    if (wasToggle && !isNewToggle) {
        let next = wrapper.nextElementSibling;
        const myIndent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
        while (next && next.classList.contains('block-wrapper')) {
            const nextIndent = parseInt(next.getAttribute('data-indent') || '0', 10);
            if (nextIndent <= myIndent) break;
            next.style.display = 'flex';
            next = next.nextElementSibling;
        }
    }

    if (newType === 'number') {
        updateNumberPrefixes();
    }
    updateBlockTypeBadge(newType);
    triggerSave();
    EditorHistory.updateLastSnapshot();
    contentEl.focus();
    
    const typeDropdown = document.getElementById('nft-type-dropdown');
    if (typeDropdown) typeDropdown.style.display = 'none';
    
    showToast(`Đã chuyển thành ${getBlockTypeName(newType)}`);
}

// Multi-Block Selection & Line Operations System
let selectedBlockWrappers = [];

function clearBlockSelection() {
    if (selectedBlockWrappers && selectedBlockWrappers.length) {
        selectedBlockWrappers.forEach(w => w.classList.remove('is-block-selected'));
        selectedBlockWrappers = [];
    }
}

function selectSingleBlock(wrapper) {
    if (!wrapper) return;
    clearBlockSelection();
    wrapper.classList.add('is-block-selected');
    wrapper.classList.add('is-focused');
    selectedBlockWrappers = [wrapper];
    activeBlockId = wrapper.getAttribute('data-id');
    const contentEl = wrapper.querySelector('.block-content');
    activeBlockElement = contentEl || wrapper;
    // Đặt tabindex và focus để các phím Backspace, Delete, Ctrl+C, Ctrl+X hoạt động trực tiếp trên khối
    wrapper.setAttribute('tabindex', '-1');
    wrapper.focus();
}

function selectAllBlocks() {
    if (!elements.blockEditor) return;
    const wrappers = elements.blockEditor.querySelectorAll('.block-wrapper');
    if (!wrappers.length) return;
    clearBlockSelection();
    wrappers.forEach(w => w.classList.add('is-block-selected'));
    selectedBlockWrappers = Array.from(wrappers);
    showToast(`Đã chọn toàn bộ ${wrappers.length} dòng (Ctrl+C để sao chép, Backspace để xóa)`);
}

function blockToMarkdown(wrapper) {
    if (!wrapper) return '';
    const type = wrapper.getAttribute('data-type') || 'text';
    const indent = parseInt(wrapper.getAttribute('data-indent') || '0', 10);
    const indentStr = '  '.repeat(indent);
    const contentEl = wrapper.querySelector('.block-content');

    if (type === 'image') {
        const img = contentEl ? (contentEl.querySelector('img.note-image') || contentEl.querySelector('img')) : null;
        const cap = contentEl ? contentEl.querySelector('.image-caption') : null;
        const src = img ? (img.getAttribute('src') || '') : '';
        const caption = cap ? (cap.innerText || cap.textContent || '').trim() : '';
        return `${indentStr}![${caption || 'Hình ảnh'}](${src})\n`;
    }

    if (type === 'math') {
        const latex = contentEl ? (contentEl.dataset.latex || '') : '';
        return `${indentStr}$$\n${latex}\n$$\n`;
    }

    if (type === 'embed') {
        try {
            const d = JSON.parse(contentEl ? (contentEl.dataset.embedData || '{}') : '{}');
            const hVal = (d.height && d.height !== 'auto') ? d.height : 420;
            return `${indentStr}<!-- embed: ${d.title || 'Interactive Widget'} -->\n${indentStr}<iframe sandbox="allow-scripts" srcdoc="${escapeHtml(d.html || '')}" style="width:100%;height:${hVal}px;border:none;"></iframe>\n`;
        } catch(e) {
            return `${indentStr}<!-- embed -->\n`;
        }
    }

    if (type === 'code') {
        const codeRaw = contentEl ? extractCodeFromDom(contentEl) : '';
        const lang = wrapper.getAttribute('data-lang') || '';
        const fenceLang = (lang && lang !== 'auto' && lang !== 'text') ? lang : '';
        return `${indentStr}\`\`\`${fenceLang}\n${codeRaw}\n${indentStr}\`\`\`\n`;
    }

    const rawText = contentEl ? (contentEl.innerText !== undefined ? contentEl.innerText : (contentEl.textContent || '')) : '';
    const text = rawText.trim();

    if (type === 'h1' || type === 'toggle-h1') return `${indentStr}# ${text}\n`;
    if (type === 'h2' || type === 'toggle-h2') return `${indentStr}## ${text}\n`;
    if (type === 'h3' || type === 'toggle-h3') return `${indentStr}### ${text}\n`;
    if (type === 'bullet') return `${indentStr}- ${text}\n`;
    if (type === 'number') return `${indentStr}1. ${text}\n`;
    if (type === 'todo') {
        const isChecked = wrapper.querySelector('.todo-cb')?.checked;
        return `${indentStr}${isChecked ? '[x]' : '[ ]'} ${text}\n`;
    }
    if (type === 'quote') return `${indentStr}> ${text}\n`;
    if (type === 'divider') return `${indentStr}---\n`;
    return `${indentStr}${rawText}\n`;
}

function blockToHtml(wrapper) {
    if (!wrapper) return '';
    const type = wrapper.getAttribute('data-type') || 'text';
    const contentEl = wrapper.querySelector('.block-content');
    if (type === 'image') {
        const img = contentEl ? (contentEl.querySelector('img.note-image') || contentEl.querySelector('img')) : null;
        const cap = contentEl ? contentEl.querySelector('.image-caption') : null;
        const src = img ? (img.getAttribute('src') || '') : '';
        const caption = cap ? (cap.innerText || cap.textContent || '').trim() : '';
        return `<p><img src="${src}" alt="${escapeHtml(caption)}"></p>`;
    }
    if (type === 'math') {
        const latex = contentEl ? (contentEl.dataset.latex || '') : '';
        return `<div class="math-block" data-latex="${escapeHtml(latex)}"><p>$$ ${escapeHtml(latex)} $$</p></div>`;
    }
    if (type === 'embed') {
        try {
            const d = JSON.parse(contentEl ? (contentEl.dataset.embedData || '{}') : '{}');
            const hVal = (d.height && d.height !== 'auto') ? d.height : 420;
            return `<div class="embed-widget" data-title="${escapeHtml(d.title || '')}"><iframe sandbox="allow-scripts" srcdoc="${escapeHtml(d.html || '')}" style="width:100%;height:${hVal}px;border:none;border-radius:8px;"></iframe></div>`;
        } catch(e) {
            return '';
        }
    }
    if (type === 'code') {
        const codeRaw = contentEl ? extractCodeFromDom(contentEl) : '';
        return `<pre><code>${escapeHtml(codeRaw)}</code></pre>`;
    }
    const html = contentEl ? contentEl.innerHTML : '';
    if (type === 'h1') return `<h1>${html}</h1>`;
    if (type === 'h2') return `<h2>${html}</h2>`;
    if (type === 'h3') return `<h3>${html}</h3>`;
    if (type === 'bullet') return `<ul><li>${html}</li></ul>`;
    if (type === 'number') return `<ol><li>${html}</li></ol>`;
    if (type === 'todo') {
        const isChecked = wrapper.querySelector('.todo-cb')?.checked;
        return `<p>[${isChecked ? 'x' : ' '}] ${html}</p>`;
    }
    if (type === 'quote') return `<blockquote>${html}</blockquote>`;
    if (type === 'divider') return `<hr>`;
    return `<p>${html}</p>`;
}

function initMultiBlockSelection() {
    let isMouseDown = false;
    let dragStartWrapper = null;

    if (!elements.blockEditor) return;

    elements.blockEditor.addEventListener('mousedown', (e) => {
        if (e.target.closest('.block-handle') || e.target.closest('.todo-cb') || e.target.closest('.toggle-icon') || e.target.closest('.image-toolbar') || e.target.closest('.code-block-header') || e.target.closest('.code-line-numbers') || e.target.closest('.table-block-container') || e.target.closest('.col-resizer') || e.target.closest('.table-corner-resizer') || e.target.closest('.table-floating-toolbar') || e.target.closest('.block-wrapper[data-type="table"]')) {
            return;
        }
        isMouseDown = true;
        dragStartWrapper = e.target.closest('.block-wrapper');
        if (dragStartWrapper && dragStartWrapper.getAttribute('data-type') === 'table') {
            dragStartWrapper = null;
            isMouseDown = false;
            return;
        }
        if (!e.shiftKey && !e.target.closest('.is-block-selected')) {
            clearBlockSelection();
        }
    });

    elements.blockEditor.addEventListener('mousemove', (e) => {
        if (!isMouseDown || !dragStartWrapper) return;
        const currentWrapper = e.target.closest('.block-wrapper');
        if (currentWrapper && currentWrapper.getAttribute('data-type') === 'table') return;
        if (currentWrapper && currentWrapper !== dragStartWrapper) {
            const allWrappers = Array.from(elements.blockEditor.querySelectorAll('.block-wrapper'));
            const idx1 = allWrappers.indexOf(dragStartWrapper);
            const idx2 = allWrappers.indexOf(currentWrapper);
            if (idx1 !== -1 && idx2 !== -1) {
                const start = Math.min(idx1, idx2);
                const end = Math.max(idx1, idx2);
                allWrappers.forEach((w, idx) => {
                    const isTable = w.getAttribute('data-type') === 'table';
                    if (idx >= start && idx <= end && !isTable) {
                        w.classList.add('is-block-selected');
                    } else {
                        w.classList.remove('is-block-selected');
                    }
                });
                selectedBlockWrappers = allWrappers.slice(start, end + 1).filter(w => w.getAttribute('data-type') !== 'table');
            }
        }
    });

    document.addEventListener('mouseup', () => {
        isMouseDown = false;
        dragStartWrapper = null;
    });

    // Keyboard handlers when blocks are selected
    document.addEventListener('keydown', (e) => {
        // Arrow keys clear selection when moving cursor
        if (selectedBlockWrappers && selectedBlockWrappers.length > 0 && !e.shiftKey) {
            if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
                clearBlockSelection();
            }
        }

        // Ctrl+A handling
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
            const activeEl = document.activeElement;
            const inEditor = activeEl && activeEl.closest('#editor-container, .block-editor');
            if (inEditor) {
                const blockContent = activeEl.closest('.block-content');
                if (blockContent) {
                    const sel = window.getSelection();
                    const textLen = (blockContent.innerText || '').trim().length;
                    const selLen = (sel ? sel.toString() : '').trim().length;
                    if (selLen >= textLen || textLen === 0) {
                        e.preventDefault();
                        selectAllBlocks();
                        return;
                    }
                } else {
                    e.preventDefault();
                    selectAllBlocks();
                    return;
                }
            }
        }

        // Multi-block / Selected line actions
        if (selectedBlockWrappers && selectedBlockWrappers.length > 0) {
            if (e.key === 'Escape') {
                clearBlockSelection();
                return;
            }

            if (e.key === 'Enter') {
                e.preventDefault();
                EditorHistory.recordBeforeAction();
                const lastBlock = selectedBlockWrappers[selectedBlockWrappers.length - 1];
                const indent = parseInt(lastBlock.getAttribute('data-indent') || '0', 10);
                const nextWrapper = createBlockElement('text', '', generateId(), indent);
                lastBlock.parentNode.insertBefore(nextWrapper, lastBlock.nextSibling);
                clearBlockSelection();
                const nextContent = nextWrapper.querySelector('.block-content');
                if (nextContent) nextContent.focus();
                updateNumberPrefixes();
                triggerSave();
                EditorHistory.updateLastSnapshot();
                return;
            }

            // Delete multi-block text / selected line (supports images, headings, etc.)
            if (e.key === 'Backspace' || e.key === 'Delete') {
                e.preventDefault();
                EditorHistory.recordBeforeAction();
                const firstBlock = selectedBlockWrappers[0];
                const prev = firstBlock.previousElementSibling;
                const next = selectedBlockWrappers[selectedBlockWrappers.length - 1].nextElementSibling;
                
                selectedBlockWrappers.forEach(w => w.remove());
                selectedBlockWrappers = [];
                clearBlockSelection();

                let targetToFocus = prev || next;
                if (!targetToFocus || !targetToFocus.classList.contains('block-wrapper')) {
                    targetToFocus = createBlockElement('text', '', generateId(), 0);
                    elements.blockEditor.appendChild(targetToFocus);
                }
                const nextContent = targetToFocus.querySelector('.block-content');
                if (nextContent && nextContent.contentEditable !== 'false') {
                    setCaretAtStart(nextContent);
                }
                updateNumberPrefixes();
                triggerSave();
                EditorHistory.updateLastSnapshot();
                showToast('🗑️ Đã xóa dòng được chọn');
                return;
            }
        }
    });

    // Global Copy handler: sao chép cả dòng (toàn bộ cấu trúc markdown + HTML)
    document.addEventListener('copy', (e) => {
        // 1. Nếu đang chọn khối (nhiều dòng hoặc 1 dòng qua click handle / ảnh)
        if (selectedBlockWrappers && selectedBlockWrappers.length > 0) {
            e.preventDefault();
            const mdText = selectedBlockWrappers.map(w => blockToMarkdown(w)).join('');
            const htmlText = selectedBlockWrappers.map(w => blockToHtml(w)).join('');
            if (e.clipboardData) {
                e.clipboardData.setData('text/plain', mdText);
                e.clipboardData.setData('text/html', htmlText);
            }
            showToast(`📋 Đã sao chép ${selectedBlockWrappers.length} dòng!`);
            return;
        }

        // 2. Nếu con trỏ chuột đang ở trong 1 block:
        const activeEl = document.activeElement;
        const currentWrapper = activeEl ? activeEl.closest('.block-wrapper') : null;
        if (currentWrapper && elements.blockEditor && elements.blockEditor.contains(currentWrapper)) {
            const sel = window.getSelection();
            const selText = sel ? sel.toString() : '';
            const contentEl = currentWrapper.querySelector('.block-content');
            const isCodeBlock = currentWrapper.getAttribute('data-type') === 'code';

            if (isCodeBlock && sel && !sel.isCollapsed && selText) {
                e.preventDefault();
                if (e.clipboardData) {
                    e.clipboardData.setData('text/plain', selText);
                }
                return;
            }

            const contentText = contentEl ? (contentEl.innerText || '').trim() : '';

            // Nếu người dùng KHÔNG bôi đen từng chữ (con trỏ chỉ nhấp nháy ở dòng đó) 
            // HOẶC toàn bộ nội dung dòng đó được bôi đen -> Copy CẢ DÒNG (cả kiểu block, ảnh, markdown)
            if (!selText || sel.isCollapsed || selText.trim() === contentText) {
                e.preventDefault();
                const mdText = blockToMarkdown(currentWrapper);
                const htmlText = blockToHtml(currentWrapper);
                if (e.clipboardData) {
                    e.clipboardData.setData('text/plain', mdText);
                    e.clipboardData.setData('text/html', htmlText);
                }
                showToast('📋 Đã sao chép cả dòng!');
                return;
            }

            // Nếu người dùng bôi đen 1 đoạn chữ: Đảm bảo giữ nguyên highlight / styling HTML
            if (sel && !sel.isCollapsed && sel.rangeCount) {
                const range = sel.getRangeAt(0);
                const container = document.createElement('div');
                container.appendChild(range.cloneContents());
                const selHtml = container.innerHTML;
                if (selHtml && (selHtml.includes('<') || selHtml.includes('style='))) {
                    e.preventDefault();
                    if (e.clipboardData) {
                        e.clipboardData.setData('text/plain', selText);
                        e.clipboardData.setData('text/html', selHtml);
                    }
                    return;
                }
            }
        }
    });

    // Global Cut handler
    document.addEventListener('cut', (e) => {
        if (selectedBlockWrappers && selectedBlockWrappers.length > 0) {
            e.preventDefault();
            EditorHistory.recordBeforeAction();
            const mdText = selectedBlockWrappers.map(w => blockToMarkdown(w)).join('');
            const htmlText = selectedBlockWrappers.map(w => blockToHtml(w)).join('');
            if (e.clipboardData) {
                e.clipboardData.setData('text/plain', mdText);
                e.clipboardData.setData('text/html', htmlText);
            }
            const firstBlock = selectedBlockWrappers[0];
            const prev = firstBlock.previousElementSibling;
            const next = selectedBlockWrappers[selectedBlockWrappers.length - 1].nextElementSibling;
            selectedBlockWrappers.forEach(w => w.remove());
            selectedBlockWrappers = [];
            clearBlockSelection();

            let targetToFocus = prev || next;
            if (!targetToFocus || !targetToFocus.classList.contains('block-wrapper')) {
                targetToFocus = createBlockElement('text', '', generateId(), 0);
                elements.blockEditor.appendChild(targetToFocus);
            }
            const nextContent = targetToFocus.querySelector('.block-content');
            if (nextContent && nextContent.contentEditable !== 'false') setCaretAtStart(nextContent);
            updateNumberPrefixes();
            triggerSave();
            EditorHistory.updateLastSnapshot();
            showToast('✂️ Đã cắt các dòng đã chọn');
            return;
        }
    });
}

function applyFormattingToSelection(formatType, value = null) {
    EditorHistory.recordBeforeAction();

    // 1. Nếu có nhiều khối dòng đang được chọn (Multi-block selection)
    if (selectedBlockWrappers && selectedBlockWrappers.length > 0) {
        selectedBlockWrappers.forEach(wrapper => {
            const contentEl = wrapper.querySelector('.block-content');
            if (!contentEl || contentEl.contentEditable === 'false') return;
            applyBlockFormat(contentEl, formatType, value);
        });
        triggerSave();
        EditorHistory.updateLastSnapshot();
        return;
    }

    // 2. Kiểm tra vùng bôi đen chữ (Text Selection)
    let sel = window.getSelection();
    if ((!sel || sel.rangeCount === 0 || sel.isCollapsed) && lastActiveRange) {
        try {
            sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(lastActiveRange);
        } catch (e) {}
    }

    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        // Nếu không có vùng bôi đen cụ thể nhưng đang ở một khối dòng đang hoạt động (activeBlockElement)
        if (activeBlockElement) {
            const targetEl = activeBlockElement.classList.contains('block-content') ? activeBlockElement : activeBlockElement.querySelector('.block-content');
            if (targetEl && targetEl.contentEditable !== 'false') {
                applyBlockFormat(targetEl, formatType, value);
                triggerSave();
                EditorHistory.updateLastSnapshot();
            }
        }
        return;
    }
    const range = sel.getRangeAt(0);

    // Tìm tất cả các khối block giao nhau với vùng bôi đen
    const allWrappers = Array.from(elements.blockEditor.querySelectorAll('.block-wrapper'));
    const intersectingWrappers = allWrappers.filter(w => {
        const c = w.querySelector('.block-content');
        if (!c) return false;
        try {
            return range.intersectsNode(c);
        } catch (e) {
            return false;
        }
    });

    if (intersectingWrappers.length <= 1) {
        // Bôi đen trong phạm vi 1 dòng
        applyInlineCommand(formatType, value);
    } else {
        // Bôi đen xuyên suốt NHIỀU DÒNG (Multi-line selection)
        intersectingWrappers.forEach((w, idx) => {
            const contentEl = w.querySelector('.block-content');
            if (!contentEl || contentEl.contentEditable === 'false') return;

            const subRange = document.createRange();
            try {
                if (idx === 0) {
                    subRange.setStart(range.startContainer, range.startOffset);
                    subRange.setEnd(contentEl, contentEl.childNodes.length);
                } else if (idx === intersectingWrappers.length - 1) {
                    subRange.setStart(contentEl, 0);
                    subRange.setEnd(range.endContainer, range.endOffset);
                } else {
                    subRange.selectNodeContents(contentEl);
                }

                sel.removeAllRanges();
                sel.addRange(subRange);
                applyInlineCommand(formatType, value);
            } catch (err) {
                applyBlockFormat(contentEl, formatType, value);
            }
        });

        // Đánh dấu trực quan các dòng đã được định dạng
        intersectingWrappers.forEach(w => w.classList.add('is-block-selected'));
        selectedBlockWrappers = intersectingWrappers;
    }

    triggerSave();
    EditorHistory.updateLastSnapshot();
}

function applyInlineCommand(formatType, value = null) {
    if (formatType === 'foreColor') {
        if (value === 'default') {
            document.execCommand('removeFormat', false, null);
        } else {
            document.execCommand('foreColor', false, value);
        }
    } else if (formatType === 'hiliteColor') {
        if (value === 'transparent') {
            document.execCommand('removeFormat', false, null);
        } else {
            document.execCommand('hiliteColor', false, value);
        }
    } else if (formatType === 'bold') {
        document.execCommand('bold', false, null);
    } else if (formatType === 'italic') {
        document.execCommand('italic', false, null);
    } else if (formatType === 'underline') {
        document.execCommand('underline', false, null);
    } else if (formatType === 'strikethrough') {
        document.execCommand('strikeThrough', false, null);
    } else if (formatType === 'removeFormat') {
        document.execCommand('removeFormat', false, null);
    } else if (formatType === 'code') {
        applyTechPillToSelection('amber');
    } else if (formatType === 'copy') {
        const sel = window.getSelection();
        if (sel) {
            navigator.clipboard.writeText(sel.toString().trim());
            showToast('Đã sao chép đoạn văn bản!');
        }
    }
}

function applyBlockFormat(contentEl, formatType, value = null) {
    if (formatType === 'foreColor') {
        if (value === 'default') {
            contentEl.style.color = '';
            contentEl.querySelectorAll('[style*="color"], font[color]').forEach(el => {
                el.style.color = '';
                if (el.tagName === 'FONT') el.removeAttribute('color');
            });
        } else {
            contentEl.style.color = value;
            contentEl.querySelectorAll('font[color]').forEach(el => el.removeAttribute('color'));
        }
    } else if (formatType === 'hiliteColor') {
        if (value === 'transparent') {
            contentEl.style.backgroundColor = '';
            contentEl.querySelectorAll('[style*="background"], mark').forEach(el => el.style.backgroundColor = '');
        } else {
            contentEl.style.backgroundColor = value;
        }
    } else if (formatType === 'bold') {
        contentEl.style.fontWeight = (contentEl.style.fontWeight === 'bold' || contentEl.style.fontWeight === '700') ? 'normal' : 'bold';
    } else if (formatType === 'italic') {
        contentEl.style.fontStyle = contentEl.style.fontStyle === 'italic' ? 'normal' : 'italic';
    } else if (formatType === 'underline') {
        contentEl.style.textDecoration = contentEl.style.textDecoration === 'underline' ? 'none' : 'underline';
    } else if (formatType === 'strikethrough') {
        contentEl.style.textDecoration = contentEl.style.textDecoration === 'line-through' ? 'none' : 'line-through';
    } else if (formatType === 'removeFormat') {
        contentEl.style.color = '';
        contentEl.style.backgroundColor = '';
        contentEl.style.fontWeight = '';
        contentEl.style.fontStyle = '';
        contentEl.style.textDecoration = '';
    }
}

const TECH_PILL_CLASSES = ['tech-pill-amber', 'tech-pill-cyan', 'tech-pill-green', 'tech-pill-red', 'tech-pill-purple', 'tech-pill-slate'];

function unwrapInlineCodeElement(codeEl, selectResult = false) {
    if (!codeEl || !codeEl.parentNode) return null;
    const textNode = document.createTextNode(codeEl.textContent || '');
    codeEl.parentNode.replaceChild(textNode, codeEl);
    if (selectResult) {
        const sel = window.getSelection();
        if (sel) {
            const r = document.createRange();
            r.selectNodeContents(textNode);
            sel.removeAllRanges();
            sel.addRange(r);
            lastActiveRange = r.cloneRange();
        }
    }
    return textNode;
}

function applyTechPillToSelection(styleName = 'amber') {
    let sel = window.getSelection();
    if ((!sel || sel.rangeCount === 0 || sel.isCollapsed) && lastActiveRange) {
        try {
            sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(lastActiveRange);
        } catch (e) {}
    }
    if (!sel || sel.rangeCount === 0) return;

    const range = sel.getRangeAt(0);
    let container = range.commonAncestorContainer;
    if (container && container.nodeType === Node.TEXT_NODE) container = container.parentElement;

    const cell = container ? container.closest('th, td') : null;
    const wrapper = container ? container.closest('.block-wrapper') : null;
    if (!wrapper || wrapper.getAttribute('data-type') === 'code') {
        showToast('ℹ️ Node lệnh dùng trong các dòng văn bản, danh sách hoặc ô bảng.');
        return;
    }

    const hostEl = cell || wrapper.querySelector('.block-content');
    if (!hostEl || !hostEl.contains(container)) return;

    EditorHistory.recordBeforeAction();

    const existingCode = container.closest ? container.closest('code.inline-code') : null;
    if (existingCode && hostEl.contains(existingCode)) {
        const targetClass = `tech-pill-${styleName}`;
        const hasSameStyle = existingCode.classList.contains(targetClass) ||
            (styleName === 'amber' && !TECH_PILL_CLASSES.some(c => existingCode.classList.contains(c)));

        if (styleName === 'clear' || hasSameStyle) {
            unwrapInlineCodeElement(existingCode, true);
            showToast('Đã gỡ khung Node lệnh');
        } else {
            TECH_PILL_CLASSES.forEach(c => existingCode.classList.remove(c));
            existingCode.classList.add(targetClass);
            const r = document.createRange();
            r.selectNodeContents(existingCode);
            sel.removeAllRanges();
            sel.addRange(r);
            lastActiveRange = r.cloneRange();
        }
        triggerSave();
        EditorHistory.updateLastSnapshot();
        return;
    }

    if (styleName === 'clear') {
        let unwrappedCount = 0;
        hostEl.querySelectorAll('code.inline-code').forEach(c => {
            try {
                if (range.intersectsNode(c)) {
                    unwrapInlineCodeElement(c, false);
                    unwrappedCount++;
                }
            } catch (e) {}
        });
        if (unwrappedCount > 0) {
            triggerSave();
            EditorHistory.updateLastSnapshot();
            showToast('Đã gỡ khung Node lệnh');
        }
        return;
    }

    if (sel.isCollapsed) return;
    const plain = sel.toString();
    if (!plain || !plain.trim()) return;

    if (cell) {
        const startCell = range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement.closest('th, td') : range.startContainer.closest('th, td');
        const endCell = range.endContainer.nodeType === Node.TEXT_NODE ? range.endContainer.parentElement.closest('th, td') : range.endContainer.closest('th, td');
        if (startCell !== endCell) {
            showToast('⚠️ Node lệnh nội dòng chỉ áp dụng trong cùng một ô');
            return;
        }
    } else {
        // Tránh bọc chéo qua nhiều dòng
        const startBlock = range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement.closest('.block-wrapper') : range.startContainer.closest('.block-wrapper');
        const endBlock = range.endContainer.nodeType === Node.TEXT_NODE ? range.endContainer.parentElement.closest('.block-wrapper') : range.endContainer.closest('.block-wrapper');
        if (startBlock !== endBlock) {
            showToast('⚠️ Node lệnh nội dòng chỉ áp dụng trong cùng một dòng');
            return;
        }
    }

    const codeEl = document.createElement('code');
    codeEl.className = `inline-code tech-pill-${styleName}`;
    codeEl.textContent = plain;

    range.deleteContents();
    range.insertNode(codeEl);

    // Đảm bảo có điểm thoát con trỏ sau thẻ <code> nếu đang ở cuối dòng
    if (!codeEl.nextSibling) {
        codeEl.parentNode.appendChild(document.createTextNode('\u00A0'));
    }

    const newRange = document.createRange();
    newRange.selectNodeContents(codeEl);
    sel.removeAllRanges();
    sel.addRange(newRange);
    lastActiveRange = newRange.cloneRange();

    triggerSave();
    EditorHistory.updateLastSnapshot();
}

function executeFormatAction(action) {
    applyFormattingToSelection(action);
}

function escapeHtml(str) {
    if (str === null || str === undefined || str === '') return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// --- MOBILE: DRAWER, BOTTOM NAV, GESTURES ---
const MOBILE_BP = 768;
function isMobileView() { return window.innerWidth <= MOBILE_BP; }

function openMobileSidebar() {
    document.getElementById('sidebar')?.classList.add('open');
    document.getElementById('sidebar-overlay')?.classList.add('show');
}
function closeMobileSidebar() {
    if (!isMobileView()) return;
    document.getElementById('sidebar')?.classList.remove('open');
    document.getElementById('sidebar-overlay')?.classList.remove('show');
}

function initMobile() {
    const toggleBtn = document.getElementById('toggle-sidebar');
    const overlay = document.getElementById('sidebar-overlay');
    const sidebar = document.getElementById('sidebar');
    if (toggleBtn) toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        sidebar.classList.contains('open') ? closeMobileSidebar() : openMobileSidebar();
    });
    if (overlay) overlay.addEventListener('click', closeMobileSidebar);

    // Vuốt từ mép trái để mở, vuốt sang trái trên sidebar để đóng
    let sx = 0, sy = 0, tracking = false, fromEdge = false;
    document.addEventListener('touchstart', (e) => {
        if (!isMobileView() || e.touches.length !== 1) return;
        sx = e.touches[0].clientX; sy = e.touches[0].clientY;
        fromEdge = sx < 24;
        tracking = fromEdge || sidebar.classList.contains('open');
    }, { passive: true });
    document.addEventListener('touchend', (e) => {
        if (!tracking) return;
        tracking = false;
        const t = e.changedTouches[0];
        const dx = t.clientX - sx, dy = Math.abs(t.clientY - sy);
        if (dy > 60) return;
        if (fromEdge && dx > 60) openMobileSidebar();
        else if (!fromEdge && dx < -60) closeMobileSidebar();
    }, { passive: true });

    // Đóng drawer khi mở Kho từ vựng hoặc tạo trang mới
    ['new-page-btn', 'sidebar-new-page-btn', 'search-btn'].forEach(id => {
        document.getElementById(id)?.addEventListener('click', closeMobileSidebar);
    });
    window.addEventListener('resize', () => {
        if (!isMobileView()) {
            sidebar.classList.remove('open');
            overlay?.classList.remove('show');
        }
    });

    // Chạm vào block → hiện tay cầm kéo (thay cho hover trên màn hình cảm ứng)
    elements.blockEditor.addEventListener('focusin', (e) => {
        elements.blockEditor.querySelectorAll('.block-wrapper.is-focused').forEach(w => w.classList.remove('is-focused'));
        e.target.closest('.block-wrapper')?.classList.add('is-focused');
    });

    initFlashcardSwipe();
}

// Flashcard: vuốt phải = Đã thuộc, vuốt trái = Cần ôn, chạm = lật
function initFlashcardSwipe() {
    const scene = document.querySelector('.flashcard-scene');
    const card = document.getElementById('flashcard-card');
    if (!scene || !card) return;
    let sx = 0, sy = 0, dx = 0, active = false, swiped = false;

    scene.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        sx = e.touches[0].clientX; sy = e.touches[0].clientY; dx = 0;
        active = true; swiped = false;
        scene.style.transition = 'none';
    }, { passive: true });

    scene.addEventListener('touchmove', (e) => {
        if (!active) return;
        dx = e.touches[0].clientX - sx;
        const dy = e.touches[0].clientY - sy;
        if (Math.abs(dy) > Math.abs(dx)) return;
        scene.style.transform = `translateX(${dx}px) rotate(${dx / 25}deg)`;
        scene.classList.toggle('swipe-right', dx > 50);
        scene.classList.toggle('swipe-left', dx < -50);
    }, { passive: true });

    scene.addEventListener('touchend', () => {
        if (!active) return;
        active = false;
        scene.style.transition = 'transform 0.25s ease';
        scene.classList.remove('swipe-left', 'swipe-right');
        if (Math.abs(dx) > 90) {
            swiped = true;
            const mastered = dx > 0;
            scene.style.transform = `translateX(${mastered ? 120 : -120}%) rotate(${mastered ? 12 : -12}deg)`;
            if (navigator.vibrate) navigator.vibrate(15);
            setTimeout(() => {
                scene.style.transition = 'none';
                scene.style.transform = '';
                vocab.markCard(mastered);
            }, 200);
        } else {
            scene.style.transform = '';
        }
    });

    // Chặn click lật thẻ sau khi vừa vuốt
    scene.addEventListener('click', (e) => {
        if (swiped) { e.stopPropagation(); e.preventDefault(); swiped = false; }
    }, true);
}

// --- PWA: SERVICE WORKER & INSTALL PROMPT ---
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    const banner = document.getElementById('pwa-install-banner');
    if (banner) banner.style.display = 'flex';
    const sidebarItem = document.getElementById('sidebar-pwa-install-item');
    if (sidebarItem) sidebarItem.style.display = 'block';
});

function triggerPwaInstall() {
    if (!deferredPrompt) {
        showToast('💡 Để cài đặt, hãy mở menu Chrome (ba chấm ⋮) và chọn "Cài đặt ứng dụng" hoặc "Thêm vào Màn hình chính"');
        return;
    }
    deferredPrompt.prompt();
    deferredPrompt.userChoice.then((choice) => {
        if (choice.outcome === 'accepted') {
            showToast('🎉 Đã cài đặt S-Note vào máy!');
        }
        deferredPrompt = null;
        const banner = document.getElementById('pwa-install-banner');
        if (banner) banner.style.display = 'none';
        const sidebarItem = document.getElementById('sidebar-pwa-install-item');
        if (sidebarItem) sidebarItem.style.display = 'none';
    });
}

window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    const banner = document.getElementById('pwa-install-banner');
    if (banner) banner.style.display = 'none';
    const sidebarItem = document.getElementById('sidebar-pwa-install-item');
    if (sidebarItem) sidebarItem.style.display = 'none';
    showToast('✨ Ứng dụng S-Note đã được cài đặt thành công!');
});

document.addEventListener('DOMContentLoaded', () => {
    const installBtn = document.getElementById('btn-pwa-install');
    if (installBtn) {
        installBtn.addEventListener('click', triggerPwaInstall);
    }
});

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((registration) => {
            registration.addEventListener('updatefound', () => {
                const newWorker = registration.installing;
                if (newWorker) {
                    newWorker.addEventListener('statechange', () => {
                        if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                            showToast('🚀 Đã có phiên bản cập nhật mới! Nhấn để làm mới trang.', 8000);
                        }
                    });
                }
            });
        }).catch(err => console.warn('SW register failed:', err));
    });
}

// Mở trang theo #id (dùng cho link chia sẻ và lối tắt PWA)
window.addEventListener('DOMContentLoaded', () => {
    initMobile();
    const params = new URLSearchParams(location.search);
    if (params.get('view') === 'vocab') app.showVocab();
    if (params.get('view') === 'flashcard') {
        app.showVocab();
        if (typeof vocab.switchView === 'function') vocab.switchView('flashcard');
    }
    const hashId = decodeURIComponent(location.hash.slice(1));
    if (hashId && appState.pages[hashId]) openPage(hashId);
});

// --- IMAGE MANAGEMENT & OPTIMIZATION (COMPRESSION, LIGHTBOX, MODAL, DRAG-DROP) ---
function compressImageFile(file, maxW = 1400, maxH = 1400, q = 0.82) {
    return new Promise((resolve, reject) => {
        if (!file || !file.type.startsWith('image/')) {
            return reject(new Error('Tệp không phải là hình ảnh'));
        }
        // Giữ nguyên GIF động để tránh mất hoạt ảnh
        if (file.type === 'image/gif') {
            const reader = new FileReader();
            reader.onload = (e) => resolve(e.target.result);
            reader.onerror = () => reject(new Error('Không thể đọc tệp GIF'));
            reader.readAsDataURL(file);
            return;
        }

        const reader = new FileReader();
        reader.onload = (e) => {
            const img = new Image();
            img.onload = () => {
                try {
                    let width = img.width;
                    let height = img.height;
                    if (width > maxW || height > maxH) {
                        const ratio = Math.min(maxW / width, maxH / height);
                        width = Math.round(width * ratio);
                        height = Math.round(height * ratio);
                    }
                    const canvas = document.createElement('canvas');
                    canvas.width = width;
                    canvas.height = height;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, width, height);

                    let dataUrl = canvas.toDataURL('image/webp', q);
                    if (!dataUrl.startsWith('data:image/webp')) {
                        dataUrl = canvas.toDataURL('image/jpeg', q);
                    }
                    resolve(dataUrl);
                } catch (err) {
                    resolve(e.target.result);
                }
            };
            img.onerror = () => reject(new Error('Không thể giải mã hình ảnh'));
            img.src = e.target.result;
        };
        reader.onerror = () => reject(new Error('Không thể đọc tệp'));
        reader.readAsDataURL(file);
    });
}

function renderImageBlock(contentEl, contentData) {
    let src = '';
    let caption = '';
    let width = 'fit-content';
    let align = 'center';
    let frameStyle = 'standard';

    if (contentData) {
        if (typeof contentData === 'object') {
            src = contentData.src || '';
            caption = contentData.caption || '';
            width = contentData.width || 'fit-content';
            align = contentData.align || 'center';
            frameStyle = contentData.frameStyle || 'standard';
        } else if (typeof contentData === 'string') {
            const trimmed = contentData.trim();
            if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                try {
                    const parsed = JSON.parse(trimmed);
                    src = parsed.src || '';
                    caption = parsed.caption || '';
                    width = parsed.width || 'fit-content';
                    align = parsed.align || 'center';
                    frameStyle = parsed.frameStyle || 'standard';
                } catch (e) {
                    src = trimmed;
                }
            } else {
                const mdMatch = trimmed.match(/^!\[(.*?)\]\((.+?)\)$/);
                if (mdMatch) {
                    caption = mdMatch[1] || '';
                    src = mdMatch[2] || '';
                } else if (trimmed.includes('<img')) {
                    const temp = document.createElement('div');
                    temp.innerHTML = trimmed;
                    const foundImg = temp.querySelector('img');
                    if (foundImg) {
                        src = foundImg.getAttribute('src') || '';
                        caption = foundImg.getAttribute('alt') || '';
                    }
                } else {
                    src = trimmed;
                }
            }
        }
    }

    contentEl.contentEditable = false;
    contentEl.setAttribute('data-type', 'image');
    contentEl.setAttribute('data-align', align);

    const safeCaption = escapeHtml(caption);
    const safeSrc = src ? escapeHtml(src) : '';
    const isFit = (width === 'fit-content' || width === 'auto');

    contentEl.innerHTML = `<div class="image-block-container align-${align}"><div class="image-media-wrapper frame-${frameStyle} ${isFit ? 'is-fit' : ''}" data-frame="${frameStyle}" style="width: ${width};"><div class="image-resize-handle handle-left" title="Kéo để chỉnh kích thước"></div><div class="image-resize-handle handle-right" title="Kéo để chỉnh kích thước"></div><div class="image-inner-frame"><img class="note-image" src="${safeSrc}" alt="${safeCaption || 'Hình ảnh ghi chú'}" loading="lazy" /></div><div class="image-resize-badge" style="display: none;">${width}</div><div class="image-toolbar" contenteditable="false"><button type="button" class="img-btn ${isFit ? 'active' : ''}" data-action="resize-fit" title="Vừa vặn (Kích thước tự nhiên)">Vừa</button><button type="button" class="img-btn ${width === '25%' ? 'active' : ''}" data-action="resize-25" title="25% chiều rộng">25%</button><button type="button" class="img-btn ${width === '50%' ? 'active' : ''}" data-action="resize-50" title="50% chiều rộng">50%</button><button type="button" class="img-btn ${width === '75%' ? 'active' : ''}" data-action="resize-75" title="75% chiều rộng">75%</button><button type="button" class="img-btn ${width === '100%' ? 'active' : ''}" data-action="resize-100" title="100% chiều rộng">100%</button><span class="img-tb-divider"></span><button type="button" class="img-btn" data-action="toggle-frame" title="Đổi khung ảnh: Chuẩn / Bóng đổ / Bo tròn / Không viền"><i class="ri-artboard-line"></i></button><span class="img-tb-divider"></span><button type="button" class="img-btn ${align === 'left' ? 'active' : ''}" data-action="align-left" title="Căn trái"><i class="ri-align-left"></i></button><button type="button" class="img-btn ${align === 'center' || !align ? 'active' : ''}" data-action="align-center" title="Căn giữa"><i class="ri-align-center"></i></button><button type="button" class="img-btn ${align === 'right' ? 'active' : ''}" data-action="align-right" title="Căn phải"><i class="ri-align-right"></i></button><span class="img-tb-divider"></span><button type="button" class="img-btn" data-action="caption" title="Thêm/sửa chú thích"><i class="ri-chat-1-line"></i></button><button type="button" class="img-btn" data-action="zoom" title="Xem ảnh toàn màn hình"><i class="ri-zoom-in-line"></i></button><button type="button" class="img-btn" data-action="download" title="Tải ảnh về máy"><i class="ri-download-2-line"></i></button><button type="button" class="img-btn danger" data-action="delete" title="Xóa dòng ảnh"><i class="ri-delete-bin-line"></i></button></div></div><div class="image-caption" contenteditable="true" data-placeholder="Thêm chú thích ảnh...">${safeCaption}</div></div>`.trim();

    const container = contentEl.querySelector('.image-block-container');
    const mediaWrap = contentEl.querySelector('.image-media-wrapper');
    const imgEl = contentEl.querySelector('.note-image');
    const captionEl = contentEl.querySelector('.image-caption');
    const badge = contentEl.querySelector('.image-resize-badge');
    const leftHandle = contentEl.querySelector('.handle-left');
    const rightHandle = contentEl.querySelector('.handle-right');

    // Interactive Drag-to-Resize on Left & Right handles
    const setupResizeHandle = (handle, isLeft) => {
        if (!handle) return;
        const startResize = (e) => {
            e.preventDefault();
            e.stopPropagation();
            EditorHistory.recordBeforeAction();
            handle.classList.add('is-resizing');
            if (badge) {
                badge.textContent = mediaWrap.style.width || '100%';
                badge.style.display = 'block';
            }

            const startX = e.type.startsWith('touch') ? e.touches[0].clientX : e.clientX;
            const containerWidth = container.offsetWidth || 800;
            const startMediaWidth = mediaWrap.offsetWidth;

            const onMove = (moveEvt) => {
                const clientX = moveEvt.type.startsWith('touch') ? moveEvt.touches[0].clientX : moveEvt.clientX;
                const deltaX = clientX - startX;
                const change = isLeft ? -deltaX * 2 : deltaX * 2;
                let newPx = startMediaWidth + (align === 'center' ? change : (isLeft ? -deltaX : deltaX));
                let newPercent = Math.round((newPx / containerWidth) * 100);
                if (newPercent < 20) newPercent = 20;
                if (newPercent > 100) newPercent = 100;

                mediaWrap.style.width = `${newPercent}%`;
                mediaWrap.classList.remove('is-fit');
                if (badge) {
                    badge.textContent = `${newPercent}%`;
                    badge.style.display = 'block';
                }
                contentEl.querySelectorAll('[data-action^="resize-"]').forEach(b => {
                    b.classList.toggle('active', b.getAttribute('data-action') === `resize-${newPercent}`);
                });
            };

            const onEnd = () => {
                handle.classList.remove('is-resizing');
                if (badge) badge.style.display = 'none';
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onEnd);
                document.removeEventListener('touchmove', onMove);
                document.removeEventListener('touchend', onEnd);
                triggerSave();
                EditorHistory.updateLastSnapshot();
            };

            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onEnd);
            document.addEventListener('touchmove', onMove);
            document.addEventListener('touchend', onEnd);
        };

        handle.addEventListener('mousedown', startResize);
        handle.addEventListener('touchstart', startResize, { passive: false });
    };

    setupResizeHandle(leftHandle, true);
    setupResizeHandle(rightHandle, false);

    // Bấm vào ảnh hoặc vùng ảnh: Chọn toàn bộ dòng ảnh (cho phép xóa bằng Backspace/Delete hoặc copy bằng Ctrl+C)
    container.addEventListener('click', (e) => {
        if (e.target.closest('.image-toolbar') || e.target.closest('.image-caption') || e.target.closest('.image-resize-handle')) return;
        const wrapper = contentEl.closest('.block-wrapper');
        if (wrapper) {
            selectSingleBlock(wrapper);
        }
    });

    // Nhấp đúp vào ảnh: Phóng to xem chi tiết trong lightbox
    if (imgEl) {
        imgEl.addEventListener('dblclick', (e) => {
            e.stopPropagation();
            const curCap = captionEl ? (captionEl.innerText || captionEl.textContent || '').trim() : '';
            openImageLightbox(imgEl.src, curCap);
        });
    }

    if (captionEl) {
        if (!caption) {
            captionEl.style.display = 'none';
        }
        captionEl.addEventListener('input', () => {
            triggerSave();
        });
        captionEl.addEventListener('blur', () => {
            if (!captionEl.innerText.trim()) {
                captionEl.style.display = 'none';
            }
        });
        captionEl.addEventListener('keydown', (e) => {
            if (e.key === 'Backspace' && (!captionEl.innerText || !captionEl.innerText.trim())) {
                e.preventDefault();
                const wrapper = contentEl.closest('.block-wrapper');
                if (wrapper) {
                    EditorHistory.recordBeforeAction();
                    const prev = wrapper.previousElementSibling || wrapper.nextElementSibling;
                    wrapper.remove();
                    clearBlockSelection();
                    if (prev) {
                        const targetContent = prev.querySelector('.block-content');
                        if (targetContent && targetContent.contentEditable !== 'false') setCaretAtStart(targetContent);
                    } else {
                        focusFirstBlockOrCreate();
                    }
                    updateNumberPrefixes();
                    triggerSave();
                    EditorHistory.updateLastSnapshot();
                    showToast('🗑️ Đã xóa dòng ảnh');
                }
                return;
            }
            if (e.key === 'Enter') {
                e.preventDefault();
                EditorHistory.recordBeforeAction();
                const wrapper = contentEl.closest('.block-wrapper');
                const nextWrapper = createBlockElement('text', '', generateId(), parseInt(wrapper.getAttribute('data-indent') || '0', 10));
                wrapper.parentNode.insertBefore(nextWrapper, wrapper.nextSibling);
                const nextContent = nextWrapper.querySelector('.block-content');
                if (nextContent) nextContent.focus();
                triggerSave();
                EditorHistory.updateLastSnapshot();
            }
        });
    }

    contentEl.querySelectorAll('.img-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const action = btn.getAttribute('data-action');
            if (action === 'resize-fit') {
                EditorHistory.recordBeforeAction();
                mediaWrap.style.width = 'fit-content';
                mediaWrap.classList.add('is-fit');
                contentEl.querySelectorAll('[data-action^="resize-"]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                triggerSave();
                EditorHistory.updateLastSnapshot();
                showToast('📐 Kích thước tự nhiên (Vừa vặn)');
            } else if (action === 'resize-25') {
                EditorHistory.recordBeforeAction();
                mediaWrap.style.width = '25%';
                mediaWrap.classList.remove('is-fit');
                contentEl.querySelectorAll('[data-action^="resize-"]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                triggerSave();
                EditorHistory.updateLastSnapshot();
            } else if (action === 'resize-50') {
                EditorHistory.recordBeforeAction();
                mediaWrap.style.width = '50%';
                mediaWrap.classList.remove('is-fit');
                contentEl.querySelectorAll('[data-action^="resize-"]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                triggerSave();
                EditorHistory.updateLastSnapshot();
            } else if (action === 'resize-75') {
                EditorHistory.recordBeforeAction();
                mediaWrap.style.width = '75%';
                mediaWrap.classList.remove('is-fit');
                contentEl.querySelectorAll('[data-action^="resize-"]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                triggerSave();
                EditorHistory.updateLastSnapshot();
            } else if (action === 'resize-100') {
                EditorHistory.recordBeforeAction();
                mediaWrap.style.width = '100%';
                mediaWrap.classList.remove('is-fit');
                contentEl.querySelectorAll('[data-action^="resize-"]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                triggerSave();
                EditorHistory.updateLastSnapshot();
            } else if (action === 'toggle-frame') {
                EditorHistory.recordBeforeAction();
                const frameStyles = ['standard', 'shadow', 'rounded', 'clean'];
                const curFrame = mediaWrap.getAttribute('data-frame') || 'standard';
                const nextIdx = (frameStyles.indexOf(curFrame) + 1) % frameStyles.length;
                const newFrame = frameStyles[nextIdx];
                frameStyles.forEach(f => mediaWrap.classList.remove(`frame-${f}`));
                mediaWrap.classList.add(`frame-${newFrame}`);
                mediaWrap.setAttribute('data-frame', newFrame);
                triggerSave();
                EditorHistory.updateLastSnapshot();
                const frameLabels = { standard: 'Chuẩn (Viền nhẹ)', shadow: 'Bóng đổ nổi', rounded: 'Bo tròn lớn', clean: 'Không viền' };
                showToast(`🖼️ Khung: ${frameLabels[newFrame]}`);
            } else if (action === 'align-left') {
                EditorHistory.recordBeforeAction();
                container.className = 'image-block-container align-left';
                contentEl.setAttribute('data-align', 'left');
                contentEl.querySelectorAll('[data-action^="align-"]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                triggerSave();
                EditorHistory.updateLastSnapshot();
            } else if (action === 'align-center') {
                EditorHistory.recordBeforeAction();
                container.className = 'image-block-container align-center';
                contentEl.setAttribute('data-align', 'center');
                contentEl.querySelectorAll('[data-action^="align-"]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                triggerSave();
                EditorHistory.updateLastSnapshot();
            } else if (action === 'align-right') {
                EditorHistory.recordBeforeAction();
                container.className = 'image-block-container align-right';
                contentEl.setAttribute('data-align', 'right');
                contentEl.querySelectorAll('[data-action^="align-"]').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                triggerSave();
                EditorHistory.updateLastSnapshot();
            } else if (action === 'caption') {
                captionEl.style.display = 'block';
                captionEl.focus();
            } else if (action === 'zoom') {
                const curCap = captionEl ? (captionEl.innerText || captionEl.textContent || '').trim() : '';
                openImageLightbox(imgEl.src, curCap);
            } else if (action === 'download') {
                const curCap = captionEl ? (captionEl.innerText || captionEl.textContent || '').trim() : '';
                downloadImage(imgEl.src, curCap || 'note-image');
            } else if (action === 'delete') {
                const wrapper = contentEl.closest('.block-wrapper');
                if (wrapper) {
                    EditorHistory.recordBeforeAction();
                    const prev = wrapper.previousElementSibling || wrapper.nextElementSibling;
                    wrapper.remove();
                    clearBlockSelection();
                    if (prev) {
                        const targetContent = prev.querySelector('.block-content');
                        if (targetContent && targetContent.contentEditable !== 'false') targetContent.focus();
                    } else {
                        focusFirstBlockOrCreate();
                    }
                    updateNumberPrefixes();
                    triggerSave();
                    EditorHistory.updateLastSnapshot();
                    showToast('🗑️ Đã xóa hình ảnh');
                }
            }
        });
    });
}

function insertImageFromFile(file, targetWrapper = null) {
    if (!file || !file.type.startsWith('image/')) {
        showToast('⚠️ Vui lòng chọn tệp hình ảnh hợp lệ (PNG, JPG, WebP, GIF)!');
        return;
    }

    showToast('⏳ Đang tối ưu hóa dung lượng ảnh...');

    compressImageFile(file).then(dataUrl => {
        EditorHistory.recordBeforeAction();
        let wrapper = targetWrapper;
        if (!wrapper && activeBlockElement) {
            wrapper = activeBlockElement.closest('.block-wrapper');
        }

        const indent = wrapper ? parseInt(wrapper.getAttribute('data-indent') || '0', 10) : 0;
        const imgBlock = createBlockElement('image', JSON.stringify({
            src: dataUrl,
            caption: '',
            width: 'fit-content',
            align: 'center',
            frameStyle: 'standard'
        }), generateId(), indent);

        if (wrapper && wrapper.parentNode) {
            const contentEl = wrapper.querySelector('.block-content');
            const isBlank = contentEl && (!contentEl.innerText || !contentEl.innerText.trim());
            if (isBlank) {
                wrapper.parentNode.replaceChild(imgBlock, wrapper);
            } else {
                wrapper.parentNode.insertBefore(imgBlock, wrapper.nextSibling);
            }
        } else {
            elements.blockEditor.appendChild(imgBlock);
        }

        selectSingleBlock(imgBlock);
        updateNumberPrefixes();
        triggerSave();
        EditorHistory.updateLastSnapshot();
        showToast('🖼️ Đã chèn ảnh thành công!');
    }).catch(err => {
        console.error('Lỗi chèn ảnh:', err);
        showToast('❌ Không thể xử lý ảnh: ' + (err.message || 'Lỗi'));
    });
}

function openImageLightbox(src, caption = '') {
    const modal = document.getElementById('image-lightbox-modal');
    const img = document.getElementById('lightbox-image');
    const capEl = document.getElementById('lightbox-caption');
    const zoomBtn = document.getElementById('lightbox-zoom-toggle-btn');
    if (!modal || !img) return;

    img.src = src;
    img.classList.remove('is-zoomed');
    if (capEl) capEl.textContent = caption || '';
    if (zoomBtn) zoomBtn.innerHTML = '<i class="ri-zoom-in-line"></i>';

    modal.style.display = 'flex';
}

function closeImageLightbox() {
    const modal = document.getElementById('image-lightbox-modal');
    if (modal) {
        modal.style.display = 'none';
        const img = document.getElementById('lightbox-image');
        if (img) {
            img.src = '';
            img.classList.remove('is-zoomed');
        }
    }
}

function downloadImage(src, filename = 'note-image') {
    if (!src) return;
    const cleanName = (filename.trim().replace(/[^a-zA-Z0-9_-]/g, '_') || 'note-image') + '.webp';
    const a = document.createElement('a');
    a.href = src;
    a.download = cleanName;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 100);
}

function initImageLightbox() {
    const modal = document.getElementById('image-lightbox-modal');
    if (!modal) return;

    const closeBtn = document.getElementById('lightbox-close-btn');
    const backdrop = modal.querySelector('.lightbox-backdrop');
    const zoomBtn = document.getElementById('lightbox-zoom-toggle-btn');
    const downloadBtn = document.getElementById('lightbox-download-btn');
    const img = document.getElementById('lightbox-image');

    if (closeBtn) closeBtn.onclick = closeImageLightbox;
    if (backdrop) backdrop.onclick = closeImageLightbox;

    if (zoomBtn && img) {
        zoomBtn.onclick = () => {
            const isZoomed = img.classList.toggle('is-zoomed');
            zoomBtn.innerHTML = isZoomed ? '<i class="ri-zoom-out-line"></i>' : '<i class="ri-zoom-in-line"></i>';
        };
        img.onclick = () => {
            const isZoomed = img.classList.toggle('is-zoomed');
            if (zoomBtn) {
                zoomBtn.innerHTML = isZoomed ? '<i class="ri-zoom-out-line"></i>' : '<i class="ri-zoom-in-line"></i>';
            }
        };
    }

    if (downloadBtn && img) {
        downloadBtn.onclick = () => {
            const cap = document.getElementById('lightbox-caption')?.textContent || 'image';
            downloadImage(img.src, cap);
        };
    }

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modal.style.display === 'flex') {
            closeImageLightbox();
        }
    });
}

let imageModalTargetWrapper = null;

function openImageModalForTarget(targetWrapper = null) {
    imageModalTargetWrapper = targetWrapper;
    const modal = document.getElementById('image-modal');
    if (!modal) return;

    const urlInput = document.getElementById('image-modal-url-input');
    if (urlInput) urlInput.value = '';

    switchImageModalTab('upload');
    modal.style.display = 'flex';
}

function closeImageModal() {
    const modal = document.getElementById('image-modal');
    if (modal) modal.style.display = 'none';
    imageModalTargetWrapper = null;
}

function switchImageModalTab(tabName) {
    const tabs = ['upload', 'link', 'camera'];
    tabs.forEach(t => {
        const btn = document.getElementById(`tab-img-${t}-btn`);
        const panel = document.getElementById(`panel-img-${t}`);
        if (btn) btn.classList.toggle('active', t === tabName);
        if (panel) panel.style.display = (t === tabName) ? 'block' : 'none';
    });
    if (tabName === 'link') {
        const urlInput = document.getElementById('image-modal-url-input');
        if (urlInput) setTimeout(() => urlInput.focus(), 60);
    }
}

function applyImageToTarget(src, caption = '') {
    if (!src) return;
    EditorHistory.recordBeforeAction();
    const wrapper = imageModalTargetWrapper;
    const indent = wrapper ? parseInt(wrapper.getAttribute('data-indent') || '0', 10) : 0;

    const imgBlock = createBlockElement('image', JSON.stringify({
        src: src,
        caption: caption,
        width: 'fit-content',
        align: 'center',
        frameStyle: 'standard'
    }), generateId(), indent);

    if (wrapper && wrapper.parentNode) {
        const contentEl = wrapper.querySelector('.block-content');
        const isBlank = contentEl && (!contentEl.innerText || !contentEl.innerText.trim());
        if (isBlank) {
            wrapper.parentNode.replaceChild(imgBlock, wrapper);
        } else {
            wrapper.parentNode.insertBefore(imgBlock, wrapper.nextSibling);
        }
    } else {
        elements.blockEditor.appendChild(imgBlock);
    }

    selectSingleBlock(imgBlock);
    closeImageModal();
    updateNumberPrefixes();
    triggerSave();
    EditorHistory.updateLastSnapshot();
    showToast('🖼️ Đã chèn ảnh thành công!');
}

function handleModalImageFile(file) {
    if (!file) return;
    closeImageModal();
    insertImageFromFile(file, imageModalTargetWrapper);
}

function initImageModal() {
    const modal = document.getElementById('image-modal');
    if (!modal) return;

    const closeBtn = document.getElementById('image-modal-close-btn');
    if (closeBtn) closeBtn.onclick = closeImageModal;

    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeImageModal();
    });

    document.querySelectorAll('.img-tab-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const tab = btn.getAttribute('data-tab');
            if (tab) switchImageModalTab(tab);
        });
    });

    const dropzone = document.getElementById('image-upload-dropzone');
    const fileInput = document.getElementById('image-modal-file-input');
    if (dropzone && fileInput) {
        dropzone.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            if (file) handleModalImageFile(file);
            e.target.value = '';
        });

        ['dragenter', 'dragover'].forEach(name => {
            dropzone.addEventListener(name, (e) => {
                e.preventDefault();
                e.stopPropagation();
                dropzone.classList.add('dragover');
            });
        });

        ['dragleave', 'drop'].forEach(name => {
            dropzone.addEventListener(name, (e) => {
                e.preventDefault();
                e.stopPropagation();
                dropzone.classList.remove('dragover');
            });
        });

        dropzone.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.remove('dragover');
            const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
            if (file) handleModalImageFile(file);
        });
    }

    const urlInput = document.getElementById('image-modal-url-input');
    const submitLinkBtn = document.getElementById('image-modal-submit-link-btn');
    const cancelLinkBtn = document.getElementById('image-modal-cancel-link-btn');

    if (cancelLinkBtn) cancelLinkBtn.onclick = closeImageModal;

    const submitUrl = () => {
        const url = urlInput ? urlInput.value.trim() : '';
        if (!url) {
            showToast('⚠️ Vui lòng nhập đường dẫn hình ảnh hợp lệ!');
            return;
        }
        applyImageToTarget(url, '');
    };

    if (submitLinkBtn) submitLinkBtn.onclick = submitUrl;
    if (urlInput) {
        urlInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                submitUrl();
            }
        });
    }

    const cameraTriggerBtn = document.getElementById('image-camera-trigger-btn');
    const cameraInput = document.getElementById('image-camera-input');
    if (cameraTriggerBtn && cameraInput) {
        cameraTriggerBtn.onclick = () => cameraInput.click();
        cameraInput.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            if (file) handleModalImageFile(file);
            e.target.value = '';
        });
    }
}

function initEditorDragDrop() {
    const editorScroll = document.querySelector('.editor-scroll-area') || document.getElementById('editor-container');
    if (!editorScroll) return;

    let dragTimer;

    ['dragenter', 'dragover'].forEach(eventName => {
        editorScroll.addEventListener(eventName, (e) => {
            if (e.dataTransfer && e.dataTransfer.types && Array.from(e.dataTransfer.types).includes('Files')) {
                e.preventDefault();
                editorScroll.classList.add('is-dragging-file');
                clearTimeout(dragTimer);
            }
        });
    });

    editorScroll.addEventListener('dragleave', (e) => {
        dragTimer = setTimeout(() => {
            editorScroll.classList.remove('is-dragging-file');
        }, 80);
    });

    editorScroll.addEventListener('drop', (e) => {
        editorScroll.classList.remove('is-dragging-file');
        const files = e.dataTransfer ? e.dataTransfer.files : null;
        if (!files || files.length === 0) return;

        let imageFile = null;
        for (let i = 0; i < files.length; i++) {
            if (files[i].type && files[i].type.startsWith('image/')) {
                imageFile = files[i];
                break;
            }
        }

        if (imageFile) {
            e.preventDefault();
            e.stopPropagation();
            const dropElem = document.elementFromPoint(e.clientX, e.clientY);
            const targetWrapper = dropElem ? dropElem.closest('.block-wrapper') : null;
            insertImageFromFile(imageFile, targetWrapper);
        }
    });
}

window.openImageLightbox = openImageLightbox;
window.closeImageLightbox = closeImageLightbox;
window.openImageModalForTarget = openImageModalForTarget;
window.closeImageModal = closeImageModal;

// ==========================================================================
// MATH EQUATION MODULE (KaTeX / LaTeX) - Notion Style
// ==========================================================================

function sanitizeLatexForKatex(latex) {
    if (!latex) return '';
    let res = latex.trim();
    // Strip accidental outer $$ or \[ \] if present
    res = res.replace(/^\\\[\s*/, '').replace(/\s*\\\]$/, '');
    res = res.replace(/^\$\$\s*/, '').replace(/\s*\$\$$/, '');
    res = res.replace(/^\$\s*/, '').replace(/\s*\$$/, '');
    
    // Auto-escape solitary & if not in a table / array / matrix / align environment and not already escaped
    const hasEnvironment = /\\begin\{(array|matrix|pmatrix|bmatrix|vmatrix|align|alignat|gather|cases)\}/.test(res);
    if (!hasEnvironment) {
        res = res.replace(/(?<!\\)&/g, '\\&');
    }
    return res;
}

function renderMathBlock(contentEl, initialFormula = '') {
    contentEl.contentEditable = false;
    contentEl.setAttribute('data-type', 'math');

    let formula = '';
    let meta = { scale: 1, width: 'fit-content', align: 'center', frameStyle: 'standard' };

    if (typeof initialFormula === 'object' && initialFormula !== null) {
        formula = String(initialFormula.latex || '');
        if (typeof initialFormula.scale === 'number') meta.scale = Math.max(0.7, Math.min(2, initialFormula.scale));
        if (initialFormula.width) meta.width = initialFormula.width;
        if (['left', 'center', 'right'].includes(initialFormula.align)) meta.align = initialFormula.align;
        if (['standard', 'shadow', 'bordered', 'clean'].includes(initialFormula.frameStyle)) meta.frameStyle = initialFormula.frameStyle;
    } else if (typeof initialFormula === 'string') {
        const rawTrim = initialFormula.trim();
        if (rawTrim.startsWith('{') && rawTrim.endsWith('}')) {
            try {
                const parsed = JSON.parse(rawTrim);
                if (parsed && typeof parsed === 'object' && 'latex' in parsed) {
                    formula = String(parsed.latex || '');
                    if (typeof parsed.scale === 'number') meta.scale = Math.max(0.7, Math.min(2, parsed.scale));
                    if (parsed.width) meta.width = parsed.width;
                    if (['left', 'center', 'right'].includes(parsed.align)) meta.align = parsed.align;
                    if (['standard', 'shadow', 'bordered', 'clean'].includes(parsed.frameStyle)) meta.frameStyle = parsed.frameStyle;
                } else {
                    formula = rawTrim;
                }
            } catch (e) {
                formula = rawTrim;
            }
        } else {
            formula = rawTrim;
        }
    }

    // Clean outer delimiters
    formula = formula.replace(/^\\\[\s*/, '').replace(/\s*\\\]$/, '')
                     .replace(/^\$\$\s*/, '').replace(/\s*\$\$$/, '');
    contentEl.dataset.latex = formula;
    contentEl.dataset.mathMeta = JSON.stringify(meta);
    contentEl.setAttribute('data-align', meta.align);

    const isFit = (meta.width === 'fit-content' || meta.width === 'auto');
    const scalePct = Math.round(meta.scale * 100);

    contentEl.innerHTML = `<div class="math-block-container align-${meta.align}" contenteditable="false"><div class="math-media-wrapper frame-${meta.frameStyle} ${isFit ? 'is-fit' : ''}" data-frame="${meta.frameStyle}" style="width: ${meta.width};"><div class="math-resize-handle handle-left" title="Kéo để chỉnh chiều rộng khung"></div><div class="math-resize-handle handle-right" title="Kéo để chỉnh chiều rộng khung"></div><div class="math-resize-badge" style="display: none;">${meta.width}</div><div class="math-inner-frame"><div class="math-render-area" title="Nhấp hoặc bấm Sửa để chỉnh sửa công thức" style="font-size: ${meta.scale}em;"></div></div><div class="math-toolbar" contenteditable="false"><button type="button" class="math-btn" data-action="scale-down" title="Thu nhỏ cỡ chữ công thức">A-</button><span class="math-scale-val" title="Tỷ lệ cỡ chữ công thức">${scalePct}%</span><button type="button" class="math-btn" data-action="scale-up" title="Phóng to cỡ chữ công thức">A+</button><span class="math-tb-divider"></span><button type="button" class="math-btn ${isFit ? 'active' : ''}" data-action="resize-fit" title="Ôm khít công thức">Vừa</button><button type="button" class="math-btn ${meta.width === '50%' ? 'active' : ''}" data-action="resize-50" title="50% chiều rộng">50%</button><button type="button" class="math-btn ${meta.width === '75%' ? 'active' : ''}" data-action="resize-75" title="75% chiều rộng">75%</button><button type="button" class="math-btn ${meta.width === '100%' ? 'active' : ''}" data-action="resize-100" title="100% chiều rộng">100%</button><span class="math-tb-divider"></span><button type="button" class="math-btn ${meta.align === 'left' ? 'active' : ''}" data-action="align-left" title="Căn trái"><i class="ri-align-left"></i></button><button type="button" class="math-btn ${meta.align === 'center' ? 'active' : ''}" data-action="align-center" title="Căn giữa"><i class="ri-align-center"></i></button><button type="button" class="math-btn ${meta.align === 'right' ? 'active' : ''}" data-action="align-right" title="Căn phải"><i class="ri-align-right"></i></button><button type="button" class="math-btn" data-action="toggle-frame" title="Đổi kiểu khung: Gọn nhẹ / Bóng đổ / Viền rõ / Không nền"><i class="ri-artboard-line"></i></button><span class="math-tb-divider"></span><button type="button" class="math-btn" data-action="edit" title="Chỉnh sửa công thức (LaTeX)"><i class="ri-edit-line"></i> Sửa</button><button type="button" class="math-btn" data-action="copy" title="Sao chép mã LaTeX"><i class="ri-file-copy-line"></i></button><button type="button" class="math-btn danger" data-action="delete" title="Xóa khối công thức"><i class="ri-delete-bin-line"></i></button></div></div><div class="math-editor-panel" style="display: none;"><div class="math-editor-header"><span><i class="ri-functions"></i> Công thức toán học (LaTeX / KaTeX)</span><button type="button" class="math-close-btn" data-action="close" title="Đóng">&times;</button></div><div class="math-quick-symbols"><button type="button" class="math-sym-btn" data-latex="\\frac{a}{b}" title="Phân số">a/b</button><button type="button" class="math-sym-btn" data-latex="\\sqrt{x}" title="Căn bậc 2">√x</button><button type="button" class="math-sym-btn" data-latex="^{2}" title="Số mũ">x²</button><button type="button" class="math-sym-btn" data-latex="_{1}" title="Chỉ số dưới">x₁</button><button type="button" class="math-sym-btn" data-latex="\\neq" title="Khác (≠)">≠</button><button type="button" class="math-sym-btn" data-latex="\\implies" title="Suy ra (⟹)">⟹</button><button type="button" class="math-sym-btn" data-latex="\\times" title="Nhân (×)">×</button><button type="button" class="math-sym-btn" data-latex="\\pm" title="Cộng trừ (±)">±</button><button type="button" class="math-sym-btn" data-latex="\\text{chữ}" title="Chữ tiếng Việt / Text">\\text{chữ}</button><button type="button" class="math-sym-btn" data-latex="\\begin{array}{rll}& 0000\\ 0101b & (\\text{Lỗi A}) \\\\\\ & 0000\\ 1000b & (\\text{Mask 0x08}) \\\\\\ \\hline = & 0000\\ 0000b \\implies \\mathbf{0} & (\\text{Kết quả})\\end{array}" title="Phép tính AND bit / Ma trận">Bảng tính dọc</button><button type="button" class="math-sym-btn" data-latex="\\hline" title="Gạch ngang">\\hline</button><button type="button" class="math-sym-btn" data-latex="\\mathbf{0}" title="In đậm">\\mathbf{0}</button></div><textarea class="math-latex-input" placeholder="Nhập công thức LaTeX (ví dụ: \\text{Điều kiện khớp} = (A \\& B) \\neq 0)..." rows="3"></textarea><div class="math-preview-label">Xem trước trực tiếp:</div><div class="math-preview-box"></div><div class="math-editor-actions"><span class="math-tip">Mẹo: Nhấn Ctrl+Enter để lưu nhanh</span><div class="math-action-btns"><button type="button" class="math-act-btn secondary" data-action="cancel">Hủy</button><button type="button" class="math-act-btn primary" data-action="save">Hoàn tất</button></div></div></div></div>`;

    const container = contentEl.querySelector('.math-block-container');
    const mediaWrap = contentEl.querySelector('.math-media-wrapper');
    const resizeBadge = contentEl.querySelector('.math-resize-badge');
    const leftHandle = contentEl.querySelector('.handle-left');
    const rightHandle = contentEl.querySelector('.handle-right');
    const renderArea = contentEl.querySelector('.math-render-area');
    const scaleValEl = contentEl.querySelector('.math-scale-val');
    const editorPanel = contentEl.querySelector('.math-editor-panel');
    const textarea = contentEl.querySelector('.math-latex-input');
    const previewBox = contentEl.querySelector('.math-preview-box');
    const wrapper = contentEl.closest('.block-wrapper');

    function persistMeta() {
        contentEl.dataset.mathMeta = JSON.stringify(meta);
    }

    function renderDisplayFormula(rawTex) {
        const tex = sanitizeLatexForKatex(rawTex);
        if (!tex) {
            renderArea.innerHTML = `<div class="math-placeholder"><i class="ri-functions"></i><span>Nhấp để nhập công thức toán (LaTeX / KaTeX)...</span></div>`;
            return;
        }

        if (typeof window.katex !== 'undefined') {
            try {
                katex.render(tex, renderArea, {
                    displayMode: true,
                    throwOnError: false,
                    trust: true
                });
            } catch (err) {
                renderArea.innerHTML = `<div class="math-error">Lỗi KaTeX: ${escapeHtml(err.message)}</div>`;
            }
        } else {
            renderArea.innerHTML = `<div class="math-fallback">$$\n${escapeHtml(tex)}\n$$</div>`;
        }
    }

    function renderPreviewFormula(rawTex) {
        const tex = sanitizeLatexForKatex(rawTex);
        if (!tex) {
            previewBox.innerHTML = `<span style="color: var(--text-placeholder); font-size: 13px; font-style: italic;">Chưa có công thức</span>`;
            return;
        }
        if (typeof window.katex !== 'undefined') {
            try {
                katex.render(tex, previewBox, {
                    displayMode: true,
                    throwOnError: false,
                    trust: true
                });
            } catch (err) {
                previewBox.innerHTML = `<div class="math-error" style="font-size: 11px;">${escapeHtml(err.message)}</div>`;
            }
        } else {
            previewBox.textContent = tex;
        }
    }

    function openEditor() {
        editorPanel.style.display = 'block';
        textarea.value = contentEl.dataset.latex || '';
        renderPreviewFormula(textarea.value);
        setTimeout(() => {
            textarea.focus();
            textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        }, 50);
    }

    function closeEditor() {
        editorPanel.style.display = 'none';
    }

    function saveFormula() {
        const newTex = sanitizeLatexForKatex(textarea.value);
        contentEl.dataset.latex = newTex;
        renderDisplayFormula(newTex);
        closeEditor();
        triggerSave();
        EditorHistory.updateLastSnapshot();
    }

    // Drag-to-Resize on Left & Right handles
    const setupMathResizeHandle = (handle, isLeft) => {
        if (!handle || !mediaWrap || !container) return;
        const startResize = (e) => {
            e.preventDefault();
            e.stopPropagation();
            EditorHistory.recordBeforeAction();
            handle.classList.add('is-resizing');
            if (resizeBadge) {
                resizeBadge.textContent = meta.width === 'fit-content' ? 'Vừa' : meta.width;
                resizeBadge.style.display = 'block';
            }

            const startX = e.type.startsWith('touch') ? e.touches[0].clientX : e.clientX;
            const containerWidth = container.offsetWidth || 800;
            const startMediaWidth = mediaWrap.offsetWidth;

            const onMove = (moveEvt) => {
                const clientX = moveEvt.type.startsWith('touch') ? moveEvt.touches[0].clientX : moveEvt.clientX;
                const deltaX = clientX - startX;
                const change = isLeft ? -deltaX * 2 : deltaX * 2;
                const newPx = startMediaWidth + (meta.align === 'center' ? change : (isLeft ? -deltaX : deltaX));
                let newPercent = Math.round((newPx / containerWidth) * 100);
                if (newPercent < 25) newPercent = 25;
                if (newPercent > 100) newPercent = 100;

                meta.width = `${newPercent}%`;
                mediaWrap.style.width = meta.width;
                mediaWrap.classList.remove('is-fit');
                if (resizeBadge) {
                    resizeBadge.textContent = meta.width;
                    resizeBadge.style.display = 'block';
                }
                contentEl.querySelectorAll('[data-action^="resize-"]').forEach(b => {
                    b.classList.toggle('active', b.getAttribute('data-action') === `resize-${newPercent}`);
                });
            };

            const onEnd = () => {
                handle.classList.remove('is-resizing');
                if (resizeBadge) resizeBadge.style.display = 'none';
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onEnd);
                document.removeEventListener('touchmove', onMove);
                document.removeEventListener('touchend', onEnd);
                persistMeta();
                triggerSave();
                EditorHistory.updateLastSnapshot();
            };

            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onEnd);
            document.addEventListener('touchmove', onMove);
            document.addEventListener('touchend', onEnd);
        };

        handle.addEventListener('mousedown', startResize);
        handle.addEventListener('touchstart', startResize, { passive: false });
    };

    setupMathResizeHandle(leftHandle, true);
    setupMathResizeHandle(rightHandle, false);

    // Initial render
    renderDisplayFormula(formula);

    // Event listeners
    renderArea.addEventListener('click', (e) => {
        e.stopPropagation();
        openEditor();
    });

    const scaleSteps = [0.75, 0.85, 1, 1.15, 1.35, 1.6];

    contentEl.querySelectorAll('.math-toolbar [data-action]').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const action = btn.getAttribute('data-action');

            if (action === 'scale-down' || action === 'scale-up') {
                EditorHistory.recordBeforeAction();
                let curIdx = scaleSteps.reduce((bestIdx, val, idx) =>
                    Math.abs(val - meta.scale) < Math.abs(scaleSteps[bestIdx] - meta.scale) ? idx : bestIdx, 0);
                curIdx = action === 'scale-up' ? Math.min(scaleSteps.length - 1, curIdx + 1) : Math.max(0, curIdx - 1);
                meta.scale = scaleSteps[curIdx];
                if (renderArea) renderArea.style.fontSize = `${meta.scale}em`;
                if (scaleValEl) scaleValEl.textContent = `${Math.round(meta.scale * 100)}%`;
                persistMeta();
                triggerSave();
                EditorHistory.updateLastSnapshot();
                return;
            }

            if (action === 'resize-fit' || action === 'resize-50' || action === 'resize-75' || action === 'resize-100') {
                EditorHistory.recordBeforeAction();
                const val = action === 'resize-fit' ? 'fit-content' : action.replace('resize-', '') + '%';
                meta.width = val;
                mediaWrap.style.width = val;
                mediaWrap.classList.toggle('is-fit', val === 'fit-content');
                contentEl.querySelectorAll('[data-action^="resize-"]').forEach(b => b.classList.toggle('active', b === btn));
                persistMeta();
                triggerSave();
                EditorHistory.updateLastSnapshot();
                return;
            }

            if (action === 'align-left' || action === 'align-center' || action === 'align-right') {
                EditorHistory.recordBeforeAction();
                const alignVal = action.replace('align-', '');
                meta.align = alignVal;
                container.className = `math-block-container align-${alignVal}`;
                contentEl.setAttribute('data-align', alignVal);
                contentEl.querySelectorAll('[data-action^="align-"]').forEach(b => b.classList.toggle('active', b === btn));
                persistMeta();
                triggerSave();
                EditorHistory.updateLastSnapshot();
                return;
            }

            if (action === 'toggle-frame') {
                EditorHistory.recordBeforeAction();
                const frames = ['standard', 'shadow', 'bordered', 'clean'];
                const newFrame = frames[(frames.indexOf(meta.frameStyle) + 1) % frames.length];
                meta.frameStyle = newFrame;
                frames.forEach(f => mediaWrap.classList.remove(`frame-${f}`));
                mediaWrap.classList.add(`frame-${newFrame}`);
                mediaWrap.setAttribute('data-frame', newFrame);
                persistMeta();
                triggerSave();
                EditorHistory.updateLastSnapshot();
                const labels = { standard: 'Gọn nhẹ', shadow: 'Bóng đổ', bordered: 'Viền rõ', clean: 'Không nền' };
                showToast(`📐 Khung công thức: ${labels[newFrame]}`);
                return;
            }

            if (action === 'edit') {
                openEditor();
                return;
            }

            if (action === 'copy') {
                const curTex = contentEl.dataset.latex || '';
                if (navigator.clipboard && curTex) {
                    navigator.clipboard.writeText(curTex).then(() => {
                        showToast('📋 Đã sao chép mã LaTeX vào clipboard!');
                    });
                }
                return;
            }

            if (action === 'delete') {
                EditorHistory.recordBeforeAction();
                if (wrapper) wrapper.remove();
                clearBlockSelection();
                updateNumberPrefixes();
                triggerSave();
                EditorHistory.updateLastSnapshot();
                showToast('🗑️ Đã xóa khối công thức');
                return;
            }
        });
    });

    contentEl.querySelector('[data-action="close"]').addEventListener('click', (e) => {
        e.stopPropagation();
        closeEditor();
    });

    contentEl.querySelector('[data-action="cancel"]').addEventListener('click', (e) => {
        e.stopPropagation();
        closeEditor();
    });

    contentEl.querySelector('[data-action="save"]').addEventListener('click', (e) => {
        e.stopPropagation();
        saveFormula();
    });

    textarea.addEventListener('input', () => {
        renderPreviewFormula(textarea.value);
    });

    textarea.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            saveFormula();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            closeEditor();
        }
    });

    // Quick symbol buttons insertion
    contentEl.querySelectorAll('.math-sym-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const symbol = btn.getAttribute('data-latex') || '';
            const start = textarea.selectionStart;
            const end = textarea.selectionEnd;
            const current = textarea.value;
            textarea.value = current.substring(0, start) + symbol + current.substring(end);
            textarea.focus();
            const newCursor = start + symbol.length;
            textarea.setSelectionRange(newCursor, newCursor);
            renderPreviewFormula(textarea.value);
        });
    });
}

// =========================================================================
// EMBED BLOCK (HTML INTERACTIVE WIDGET) — SƠ ĐỒ TƯƠNG TÁC STANDALONE
// =========================================================================
if (typeof window !== 'undefined' && !window.__schooldbEmbedResizeInit) {
    window.__schooldbEmbedResizeInit = true;
    window.addEventListener('message', (event) => {
        const msg = event && event.data;
        if (!msg || msg.type !== 'schooldb-embed-resize' || !msg.uid) return;
        const previewWrap = document.querySelector(`.embed-preview-wrapper[data-embed-uid="${msg.uid}"]`);
        if (!previewWrap) return;
        if (previewWrap.dataset.heightMode !== 'auto') return;
        const container = previewWrap.closest('.embed-block-container');
        if (container && container.classList.contains('is-fullscreen')) return;
        const targetH = Math.max(120, Math.min(1200, Math.ceil(Number(msg.height) || 0)));
        if (targetH > 40) {
            previewWrap.style.height = `${targetH}px`;
        }
    });
}

function buildEmbedSrcdoc(rawHtml, uid) {
    if (!rawHtml) return '';
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const vars = isLight
        ? `--background:#ffffff;--foreground:#0f172a;--card:#f8fafc;--card-foreground:#0f172a;--card-border:#cbd5e1;--border:#cbd5e1;--primary:#2563eb;--primary-foreground:#ffffff;--secondary:#e2e8f0;--secondary-foreground:#0f172a;--muted:#f1f5f9;--muted-foreground:#475569;--accent:#dbeafe;--accent-foreground:#1e40af;--destructive:#dc2626;--destructive-foreground:#ffffff;`
        : `--background:#0b1220;--foreground:#e2e8f0;--card:#1e293b;--card-foreground:#e2e8f0;--card-border:#334155;--border:#334155;--primary:#2563eb;--primary-foreground:#ffffff;--secondary:#1e293b;--secondary-foreground:#e2e8f0;--muted:#1e293b;--muted-foreground:#94a3b8;--accent:#334155;--accent-foreground:#f8fafc;--destructive:#dc2626;--destructive-foreground:#ffffff;`;

    const fallbackStyle = `<style data-schooldb-fallback>:root{${vars}}html,body{margin:0;padding:0;height:auto!important;min-height:0!important;overflow-x:hidden;box-sizing:border-box;}body{padding:8px 10px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--foreground);}button{cursor:pointer;border:1px solid rgba(100,116,139,0.45);transition:filter .15s,background .15s,border-color .15s;}button:hover{filter:brightness(0.94);}</style>`;

    const resizeScript = `<script data-schooldb-autoresize>(function(){var uid="${uid}";var lastH=0;function calc(){var b=document.body;if(!b)return 0;var rt=b.getBoundingClientRect().top;var maxB=0;for(var i=0;i<b.children.length;i++){var el=b.children[i];if(el.tagName==="SCRIPT"||el.tagName==="STYLE")continue;var r=el.getBoundingClientRect();if(r.height===0&&r.width===0)continue;var bot=r.bottom-rt;if(bot>maxB)maxB=bot;}var pb=parseFloat(getComputedStyle(b).paddingBottom)||0;var h=maxB>40?(maxB+pb+4):b.scrollHeight;return Math.ceil(h);}function send(){var h=calc();if(h>40&&Math.abs(h-lastH)>2){lastH=h;try{window.parent.postMessage({type:"schooldb-embed-resize",uid:uid,height:h},"*");}catch(e){}}}window.addEventListener("load",function(){send();setTimeout(send,120);setTimeout(send,400);setTimeout(send,900);});if(typeof ResizeObserver!=="undefined"){try{new ResizeObserver(send).observe(document.body);}catch(e){}}if(document.readyState!=="loading"){send();setTimeout(send,100);setTimeout(send,350);}})();<\/script>`;

    let out = String(rawHtml);
    if (/<head[^>]*>/i.test(out)) {
        out = out.replace(/<head([^>]*)>/i, `<head$1>${fallbackStyle}`);
    } else if (/<html[^>]*>/i.test(out)) {
        out = out.replace(/<html([^>]*)>/i, `<html$1><head>${fallbackStyle}</head>`);
    } else {
        out = fallbackStyle + out;
    }

    if (/<\/body>/i.test(out)) {
        out = out.replace(/<\/body>/i, `${resizeScript}</body>`);
    } else {
        out = out + resizeScript;
    }
    return out;
}

function refreshAllEmbedThemes() {
    document.querySelectorAll('.block-wrapper[data-type="embed"] .block-content').forEach(contentEl => {
        const iframe = contentEl.querySelector('.embed-iframe');
        const previewWrap = contentEl.querySelector('.embed-preview-wrapper');
        if (!iframe || !previewWrap) return;
        const uid = previewWrap.getAttribute('data-embed-uid') || '';
        try {
            const d = JSON.parse(contentEl.dataset.embedData || '{}');
            if (d.html) iframe.srcdoc = buildEmbedSrcdoc(d.html, uid);
        } catch (e) {}
    });
}

function renderEmbedBlock(contentEl, initialContent = '') {
    contentEl.contentEditable = false;
    contentEl.setAttribute('data-type', 'embed');
    const wrapper = contentEl.closest('.block-wrapper');
    const uid = 'emb_' + Math.random().toString(36).slice(2, 10);

    let data = {
        title: 'Sơ đồ tương tác',
        html: '',
        height: 'auto',
        width: '100%',
        align: 'center',
        frameStyle: 'standard'
    };
    if (initialContent) {
        if (typeof initialContent === 'object' && initialContent !== null) {
            data = Object.assign(data, initialContent);
        } else if (typeof initialContent === 'string') {
            const trimmed = initialContent.trim();
            if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                try {
                    data = Object.assign(data, JSON.parse(trimmed));
                } catch (e) {
                    data.html = initialContent;
                }
            } else {
                data.html = initialContent;
            }
        }
    }

    if (data.height !== 'auto') {
        const parsedH = parseInt(data.height, 10);
        data.height = (!isNaN(parsedH) && parsedH > 0) ? Math.max(160, Math.min(1200, parsedH)) : 'auto';
    }
    if (!data.width) data.width = '100%';
    if (!['left', 'center', 'right'].includes(data.align)) data.align = 'center';
    if (!['standard', 'shadow', 'rounded', 'clean'].includes(data.frameStyle)) data.frameStyle = 'standard';

    contentEl.dataset.embedData = JSON.stringify(data);
    contentEl.setAttribute('data-align', data.align);

    function formatHtmlSize(len) {
        if (!len) return '0 B';
        if (len < 1024) return len + ' B';
        return (len / 1024).toFixed(1) + ' KB';
    }

    const htmlLen = data.html ? data.html.length : 0;
    const sizeBadge = formatHtmlSize(htmlLen);
    const heightLabel = data.height === 'auto' ? 'Auto' : `${data.height}px`;
    const initialPxHeight = data.height === 'auto' ? (data.html ? 360 : 210) : data.height;
    const widthVal = data.width;

    contentEl.innerHTML = `<div class="embed-block-container align-${data.align}" contenteditable="false"><div class="embed-media-wrapper frame-${data.frameStyle}" data-frame="${data.frameStyle}" style="width: ${widthVal};"><div class="embed-resize-handle handle-left" title="Kéo để chỉnh chiều rộng"></div><div class="embed-resize-handle handle-right" title="Kéo để chỉnh chiều rộng"></div><div class="embed-resize-badge" style="display: none;">${widthVal}</div><div class="embed-inner-frame"><div class="embed-toolbar" contenteditable="false"><div class="embed-toolbar-left"><i class="ri-code-s-slash-line embed-icon" title="Khối HTML Interactive Widget"></i><span class="embed-title" contenteditable="true" spellcheck="false" title="Nhấp để sửa tên sơ đồ">${escapeHtml(data.title || 'Sơ đồ tương tác')}</span><span class="embed-size-badge" title="Dung lượng mã HTML">${sizeBadge}</span></div><div class="embed-toolbar-right"><input type="file" accept=".html,.htm,.svg" class="embed-file-input" style="display: none;"><button type="button" class="embed-btn ${widthVal === '50%' ? 'active' : ''}" data-action="resize-50" title="50% chiều rộng">50%</button><button type="button" class="embed-btn ${widthVal === '75%' ? 'active' : ''}" data-action="resize-75" title="75% chiều rộng">75%</button><button type="button" class="embed-btn ${widthVal === '100%' ? 'active' : ''}" data-action="resize-100" title="100% chiều rộng">100%</button><span class="embed-tb-divider"></span><button type="button" class="embed-btn ${data.align === 'left' ? 'active' : ''}" data-action="align-left" title="Căn trái"><i class="ri-align-left"></i></button><button type="button" class="embed-btn ${data.align === 'center' ? 'active' : ''}" data-action="align-center" title="Căn giữa"><i class="ri-align-center"></i></button><button type="button" class="embed-btn ${data.align === 'right' ? 'active' : ''}" data-action="align-right" title="Căn phải"><i class="ri-align-right"></i></button><button type="button" class="embed-btn" data-action="toggle-frame" title="Đổi khung: Chuẩn / Bóng đổ / Bo tròn / Không viền"><i class="ri-artboard-line"></i></button><span class="embed-tb-divider"></span><button type="button" class="embed-btn" data-action="import" title="Nhập file .html từ máy tính"><i class="ri-upload-2-line"></i> Nạp file</button><button type="button" class="embed-btn" data-action="edit" title="Chỉnh sửa mã HTML / CSS / JS"><i class="ri-edit-line"></i> Sửa</button><button type="button" class="embed-btn" data-action="height" title="Chỉnh chiều cao (Auto / Cố định)"><i class="ri-ruler-line"></i> <span class="embed-h-val">${heightLabel}</span></button><button type="button" class="embed-btn" data-action="fullscreen" title="Phóng to toàn màn hình"><i class="ri-fullscreen-line"></i></button><button type="button" class="embed-btn danger" data-action="delete" title="Xóa block sơ đồ"><i class="ri-delete-bin-line"></i></button></div></div><div class="embed-editor-panel" style="display: none;"><div class="embed-editor-header"><span><i class="ri-html5-line"></i> Chỉnh sửa mã nguồn HTML tương tác</span><button type="button" class="embed-close-btn" data-action="close-editor" title="Đóng">&times;</button></div><div class="embed-editor-fields"><div class="embed-field-row"><label>Tên sơ đồ:</label><input type="text" class="embed-input-title" placeholder="Tên mô tả sơ đồ..." value="${escapeHtml(data.title || '')}"></div><div class="embed-field-row"><label>Chiều cao:</label><input type="text" class="embed-input-height" placeholder="auto hoặc số px" value="${data.height}"></div></div><div class="embed-editor-code-wrap"><div class="embed-editor-code-header"><span>Mã HTML / SVG / JS (Standalone):</span><span class="embed-code-counter">${sizeBadge} / 100 KB</span></div><textarea class="embed-code-textarea" placeholder="Dán mã HTML độc lập vào đây (hỗ trợ đầy đủ SVG, CSS, JS)..." rows="9">${escapeHtml(data.html || '')}</textarea></div><div class="embed-editor-actions"><span class="embed-tip">Mẹo: Nhấn Ctrl+Enter để Lưu &amp; Chạy (gõ "auto" vào chiều cao để tự co khít)</span><div class="embed-action-btns"><button type="button" class="embed-act-btn secondary" data-action="cancel-edit">Hủy</button><button type="button" class="embed-act-btn primary" data-action="save-edit"><i class="ri-play-line"></i> Lưu &amp; Chạy</button></div></div></div><div class="embed-preview-wrapper" data-embed-uid="${uid}" data-height-mode="${data.height === 'auto' ? 'auto' : 'fixed'}" style="height: ${initialPxHeight}px;"><div class="embed-dropzone" style="display: ${data.html ? 'none' : 'flex'};"><i class="ri-html5-line embed-drop-icon"></i><div class="embed-drop-text">Kéo thả file <b>.html</b> vào đây hoặc bấm nút dưới để chèn sơ đồ tương tác</div><div class="embed-drop-actions"><button type="button" class="embed-drop-btn primary" data-action="import"><i class="ri-file-upload-line"></i> Nạp file .html</button><button type="button" class="embed-drop-btn" data-action="edit"><i class="ri-code-line"></i> Nhập mã trực tiếp</button></div></div><iframe class="embed-iframe" sandbox="allow-scripts allow-modals" style="display: ${data.html ? 'block' : 'none'};"></iframe></div></div></div></div>`;

    const container = contentEl.querySelector('.embed-block-container');
    const mediaWrap = contentEl.querySelector('.embed-media-wrapper');
    const resizeBadge = contentEl.querySelector('.embed-resize-badge');
    const leftHandle = contentEl.querySelector('.handle-left');
    const rightHandle = contentEl.querySelector('.handle-right');
    const iframe = contentEl.querySelector('.embed-iframe');
    const dropzone = contentEl.querySelector('.embed-dropzone');
    const previewWrap = contentEl.querySelector('.embed-preview-wrapper');
    const editorPanel = contentEl.querySelector('.embed-editor-panel');
    const titleEl = contentEl.querySelector('.embed-title');
    const sizeBadgeEl = contentEl.querySelector('.embed-size-badge');
    const fileInput = contentEl.querySelector('.embed-file-input');
    const hValEl = contentEl.querySelector('.embed-h-val');
    const textarea = contentEl.querySelector('.embed-code-textarea');
    const codeCounter = contentEl.querySelector('.embed-code-counter');
    const inputTitle = contentEl.querySelector('.embed-input-title');
    const inputHeight = contentEl.querySelector('.embed-input-height');
    const fsBtn = contentEl.querySelector('[data-action="fullscreen"]');

    function persistData() {
        contentEl.dataset.embedData = JSON.stringify(data);
    }

    function applyHtmlContent(newHtml, newTitle, newHeight, saveToHistory = true) {
        if (newHtml && newHtml.length > 100 * 1024) {
            showToast('⚠️ Dung lượng file HTML vượt quá 100KB (' + (newHtml.length / 1024).toFixed(1) + 'KB). Vui lòng tối ưu mã để đảm bảo đồng bộ Cloud!', 6000);
            return false;
        }

        if (saveToHistory) EditorHistory.recordBeforeAction();

        data.html = newHtml || '';
        if (newTitle) data.title = newTitle;
        if (newHeight === 'auto') {
            data.height = 'auto';
        } else if (newHeight !== undefined && newHeight !== null && newHeight !== '') {
            const p = parseInt(newHeight, 10);
            if (!isNaN(p) && p > 0) data.height = Math.max(160, Math.min(1200, p));
        }

        persistData();

        const sz = formatHtmlSize(data.html.length);
        if (sizeBadgeEl) sizeBadgeEl.textContent = sz;
        if (codeCounter) codeCounter.textContent = sz + ' / 100 KB';
        if (titleEl) titleEl.textContent = data.title;
        if (inputTitle) inputTitle.value = data.title;
        if (hValEl) hValEl.textContent = data.height === 'auto' ? 'Auto' : `${data.height}px`;
        if (inputHeight) inputHeight.value = data.height;
        if (previewWrap) {
            previewWrap.setAttribute('data-height-mode', data.height === 'auto' ? 'auto' : 'fixed');
            previewWrap.style.height = (data.height === 'auto' ? (data.html ? 360 : 210) : data.height) + 'px';
        }

        if (data.html) {
            if (dropzone) dropzone.style.display = 'none';
            if (iframe) {
                iframe.style.display = 'block';
                iframe.srcdoc = buildEmbedSrcdoc(data.html, uid);
            }
        } else {
            if (dropzone) dropzone.style.display = 'flex';
            if (iframe) {
                iframe.style.display = 'none';
                iframe.srcdoc = '';
            }
        }

        if (saveToHistory) {
            EditorHistory.record(true);
            triggerSave();
        }
        return true;
    }

    // Load initial iframe content
    if (data.html && iframe) {
        iframe.srcdoc = buildEmbedSrcdoc(data.html, uid);
    }

    // Interactive Drag-to-Resize on Left & Right handles (Image Block parity)
    const setupEmbedResizeHandle = (handle, isLeft) => {
        if (!handle || !mediaWrap || !container) return;
        const startResize = (e) => {
            e.preventDefault();
            e.stopPropagation();
            EditorHistory.recordBeforeAction();
            handle.classList.add('is-resizing');
            if (iframe) iframe.style.pointerEvents = 'none';
            if (resizeBadge) {
                resizeBadge.textContent = mediaWrap.style.width || '100%';
                resizeBadge.style.display = 'block';
            }

            const startX = e.type.startsWith('touch') ? e.touches[0].clientX : e.clientX;
            const containerWidth = container.offsetWidth || 800;
            const startMediaWidth = mediaWrap.offsetWidth;

            const onMove = (moveEvt) => {
                const clientX = moveEvt.type.startsWith('touch') ? moveEvt.touches[0].clientX : moveEvt.clientX;
                const deltaX = clientX - startX;
                const change = isLeft ? -deltaX * 2 : deltaX * 2;
                const newPx = startMediaWidth + (data.align === 'center' ? change : (isLeft ? -deltaX : deltaX));
                let newPercent = Math.round((newPx / containerWidth) * 100);
                if (newPercent < 30) newPercent = 30;
                if (newPercent > 100) newPercent = 100;

                data.width = `${newPercent}%`;
                mediaWrap.style.width = data.width;
                if (resizeBadge) {
                    resizeBadge.textContent = data.width;
                    resizeBadge.style.display = 'block';
                }
                contentEl.querySelectorAll('[data-action^="resize-"]').forEach(b => {
                    b.classList.toggle('active', b.getAttribute('data-action') === `resize-${newPercent}`);
                });
            };

            const onEnd = () => {
                handle.classList.remove('is-resizing');
                if (iframe) iframe.style.pointerEvents = '';
                if (resizeBadge) resizeBadge.style.display = 'none';
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onEnd);
                document.removeEventListener('touchmove', onMove);
                document.removeEventListener('touchend', onEnd);
                persistData();
                triggerSave();
                EditorHistory.updateLastSnapshot();
            };

            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onEnd);
            document.addEventListener('touchmove', onMove);
            document.addEventListener('touchend', onEnd);
        };

        handle.addEventListener('mousedown', startResize);
        handle.addEventListener('touchstart', startResize, { passive: false });
    };

    setupEmbedResizeHandle(leftHandle, true);
    setupEmbedResizeHandle(rightHandle, false);

    // Click container (outside toolbar/editor/handles) selects block like Image Block
    if (container) {
        container.addEventListener('click', (e) => {
            if (e.target.closest('.embed-toolbar') || e.target.closest('.embed-editor-panel') || e.target.closest('.embed-resize-handle') || e.target.closest('.embed-drop-actions')) return;
            if (wrapper) selectSingleBlock(wrapper);
        });
    }

    // Editable title
    if (titleEl) {
        titleEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                titleEl.blur();
            }
        });
        titleEl.addEventListener('blur', () => {
            const val = (titleEl.innerText || titleEl.textContent || '').trim();
            if (val && val !== data.title) {
                EditorHistory.recordBeforeAction();
                data.title = val;
                persistData();
                if (inputTitle) inputTitle.value = val;
                EditorHistory.record(true);
                triggerSave();
            }
        });
    }

    function handleImportedFile(file) {
        if (!file) return;
        if (!file.name.match(/\.(html|htm|svg)$/i)) {
            showToast('⚠️ Vui lòng chọn file có định dạng .html, .htm hoặc .svg', 4000);
            return;
        }
        if (file.size > 100 * 1024) {
            showToast('⚠️ File ' + file.name + ' lớn hơn 100KB (' + Math.round(file.size / 1024) + 'KB). Vui lòng chọn file dưới 100KB để đồng bộ Cloud!', 6000);
            return;
        }
        const reader = new FileReader();
        reader.onload = (evt) => {
            const text = evt.target.result;
            let autoTitle = data.title;
            if (!autoTitle || autoTitle === 'Sơ đồ tương tác' || autoTitle === 'Sơ đồ tương tác HTML') {
                const titleMatch = text.match(/<title[^>]*>([^<]+)<\/title>/i);
                autoTitle = titleMatch ? titleMatch[1].trim() : file.name.replace(/\.[^/.]+$/, '');
            }
            applyHtmlContent(text, autoTitle, data.height, true);
            if (textarea) textarea.value = text;
            showToast('🎉 Đã nạp thành công: ' + autoTitle);
        };
        reader.readAsText(file);
    }

    // File input handler
    if (fileInput) {
        fileInput.addEventListener('change', (e) => {
            const file = e.target.files && e.target.files[0];
            handleImportedFile(file);
            fileInput.value = '';
        });
    }

    // Button clicks inside toolbar / dropzone / editor
    contentEl.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn) return;
        e.stopPropagation();
        const action = btn.getAttribute('data-action');

        if (action === 'resize-50' || action === 'resize-75' || action === 'resize-100') {
            const pct = action.replace('resize-', '') + '%';
            EditorHistory.recordBeforeAction();
            data.width = pct;
            if (mediaWrap) mediaWrap.style.width = pct;
            contentEl.querySelectorAll('[data-action^="resize-"]').forEach(b => b.classList.toggle('active', b === btn));
            persistData();
            EditorHistory.record(true);
            triggerSave();
            return;
        }

        if (action === 'align-left' || action === 'align-center' || action === 'align-right') {
            const alignVal = action.replace('align-', '');
            EditorHistory.recordBeforeAction();
            data.align = alignVal;
            if (container) {
                container.classList.remove('align-left', 'align-center', 'align-right');
                container.classList.add(`align-${alignVal}`);
            }
            contentEl.setAttribute('data-align', alignVal);
            contentEl.querySelectorAll('[data-action^="align-"]').forEach(b => b.classList.toggle('active', b === btn));
            persistData();
            EditorHistory.record(true);
            triggerSave();
            return;
        }

        if (action === 'toggle-frame') {
            EditorHistory.recordBeforeAction();
            const frameStyles = ['standard', 'shadow', 'rounded', 'clean'];
            const curFrame = data.frameStyle || 'standard';
            const newFrame = frameStyles[(frameStyles.indexOf(curFrame) + 1) % frameStyles.length];
            data.frameStyle = newFrame;
            if (mediaWrap) {
                frameStyles.forEach(f => mediaWrap.classList.remove(`frame-${f}`));
                mediaWrap.classList.add(`frame-${newFrame}`);
                mediaWrap.setAttribute('data-frame', newFrame);
            }
            persistData();
            EditorHistory.record(true);
            triggerSave();
            const frameLabels = { standard: 'Chuẩn (Viền nhẹ)', shadow: 'Bóng đổ nổi', rounded: 'Bo tròn lớn', clean: 'Không viền' };
            showToast(`🖼️ Khung: ${frameLabels[newFrame]}`);
            return;
        }

        if (action === 'import') {
            if (fileInput) fileInput.click();
            return;
        }

        if (action === 'edit') {
            if (editorPanel) {
                const isOpen = editorPanel.style.display !== 'none';
                editorPanel.style.display = isOpen ? 'none' : 'flex';
                if (!isOpen) {
                    if (textarea) {
                        textarea.value = data.html || '';
                        textarea.focus();
                    }
                    if (inputTitle) inputTitle.value = data.title || '';
                    if (inputHeight) inputHeight.value = data.height;
                }
            }
            return;
        }

        if (action === 'close-editor' || action === 'cancel-edit') {
            if (editorPanel) editorPanel.style.display = 'none';
            return;
        }

        if (action === 'save-edit') {
            const newHtml = textarea ? textarea.value : '';
            const newTitle = inputTitle ? inputTitle.value.trim() : data.title;
            const rawH = inputHeight ? inputHeight.value.trim().toLowerCase() : String(data.height);
            const newH = (rawH === 'auto' || rawH === '') ? 'auto' : parseInt(rawH, 10);
            if (applyHtmlContent(newHtml, newTitle, newH, true)) {
                if (editorPanel) editorPanel.style.display = 'none';
                showToast('✅ Đã lưu và cập nhật sơ đồ tương tác!');
            }
            return;
        }

        if (action === 'height') {
            const heights = ['auto', 360, 480, 640];
            const curIdx = heights.indexOf(data.height);
            const nextH = heights[(curIdx + 1) % heights.length];
            applyHtmlContent(data.html, data.title, nextH, true);
            showToast(nextH === 'auto' ? '📐 Chiều cao: Tự động co khít nội dung' : `📐 Chiều cao cố định: ${nextH}px`);
            return;
        }

        if (action === 'fullscreen') {
            if (!container) return;
            const isFs = container.classList.toggle('is-fullscreen');
            if (fsBtn) {
                fsBtn.innerHTML = isFs ? '<i class="ri-fullscreen-exit-line"></i>' : '<i class="ri-fullscreen-line"></i>';
                fsBtn.title = isFs ? 'Thu nhỏ lại' : 'Phóng to toàn màn hình';
            }
            if (isFs) {
                showToast('🔍 Đang xem toàn màn hình (Bấm lại nút hoặc phím Esc để thu nhỏ)');
                const escHandler = (evt) => {
                    if (evt.key === 'Escape' && container.classList.contains('is-fullscreen')) {
                        container.classList.remove('is-fullscreen');
                        if (fsBtn) {
                            fsBtn.innerHTML = '<i class="ri-fullscreen-line"></i>';
                            fsBtn.title = 'Phóng to toàn màn hình';
                        }
                        window.removeEventListener('keydown', escHandler);
                    }
                };
                window.addEventListener('keydown', escHandler);
            }
            return;
        }

        if (action === 'delete') {
            if (confirm(`Bạn có chắc muốn xóa sơ đồ "${data.title || 'này'}" không?`)) {
                EditorHistory.recordBeforeAction();
                if (wrapper) wrapper.remove();
                clearBlockSelection();
                EditorHistory.record(true);
                triggerSave();
            }
            return;
        }
    });

    // Textarea counter & Ctrl+Enter in editor
    if (textarea) {
        textarea.addEventListener('input', () => {
            if (codeCounter) codeCounter.textContent = formatHtmlSize(textarea.value.length) + ' / 100 KB';
        });
        textarea.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                const newHtml = textarea.value;
                const newTitle = inputTitle ? inputTitle.value.trim() : data.title;
                const rawH = inputHeight ? inputHeight.value.trim().toLowerCase() : String(data.height);
                const newH = (rawH === 'auto' || rawH === '') ? 'auto' : parseInt(rawH, 10);
                if (applyHtmlContent(newHtml, newTitle, newH, true)) {
                    if (editorPanel) editorPanel.style.display = 'none';
                    showToast('✅ Đã lưu và cập nhật sơ đồ tương tác!');
                }
            }
        });
    }

    // Drag and drop onto container
    if (container) {
        ['dragenter', 'dragover'].forEach(eventName => {
            container.addEventListener(eventName, (e) => {
                e.preventDefault();
                e.stopPropagation();
                container.classList.add('drag-over');
            });
        });
        ['dragleave', 'dragend'].forEach(eventName => {
            container.addEventListener(eventName, (e) => {
                e.preventDefault();
                e.stopPropagation();
                container.classList.remove('drag-over');
            });
        });
        container.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            container.classList.remove('drag-over');
            const files = e.dataTransfer && e.dataTransfer.files;
            if (files && files.length > 0) {
                handleImportedFile(files[0]);
            }
        });
    }
}

function renderTableBlock(contentEl, initialContent = '') {
    contentEl.contentEditable = false;
    contentEl.setAttribute('data-type', 'table');
    contentEl.style.padding = '0';
    contentEl.style.margin = '0';
    contentEl.style.minHeight = '0';
    contentEl.style.background = 'transparent';

    const parentWrapper = contentEl.closest('.block-wrapper');
    if (parentWrapper) {
        parentWrapper.style.padding = '0';
        parentWrapper.style.margin = '2px 0';
        parentWrapper.style.minHeight = '0';
        parentWrapper.style.background = 'transparent';
        parentWrapper.setAttribute('data-type', 'table');
    }

    let tableData = {
        hasHeader: true,
        isFullWidth: false,
        tableWidth: 'max-content',
        colWidths: [],
        rowHeights: [],
        rows: [
            ['Tiêu đề 1', 'Tiêu đề 2', 'Tiêu đề 3'],
            ['', '', ''],
            ['', '', '']
        ]
    };

    if (initialContent) {
        if (typeof initialContent === 'object' && initialContent.rows) {
            tableData = Object.assign(tableData, initialContent);
        } else if (typeof initialContent === 'string' && initialContent.trim().startsWith('{')) {
            try {
                const parsed = JSON.parse(initialContent);
                if (parsed && Array.isArray(parsed.rows) && parsed.rows.length > 0) {
                    tableData = Object.assign(tableData, parsed);
                }
            } catch (e) {}
        }
    }

    if (!Array.isArray(tableData.rows) || tableData.rows.length === 0) {
        tableData.rows = [
            ['Tiêu đề 1', 'Tiêu đề 2', 'Tiêu đề 3'],
            ['', '', ''],
            ['', '', '']
        ];
    }

    const maxCols = Math.max(...tableData.rows.map(r => Array.isArray(r) ? r.length : 0), 1);
    tableData.rows.forEach(r => {
        while (r.length < maxCols) r.push('');
    });

    const container = document.createElement('div');
    container.className = 'table-block-container';
    container.contentEditable = 'false';

    let frameLabel = tableData.isFullWidth ? 'Khung: 100%' : (tableData.tableWidth && tableData.tableWidth !== 'max-content' ? 'Khung: Tùy chỉnh' : 'Khung: Fit');

    container.innerHTML = `
        <div class="table-floating-toolbar" contenteditable="false">
            <button type="button" class="tbl-btn ${tableData.hasHeader ? 'active' : ''}" data-action="toggle-header" title="Bật/Tắt hàng tiêu đề">
                <i class="ri-heading"></i> <span>Tiêu đề</span>
            </button>
            <button type="button" class="tbl-btn ${tableData.isFullWidth ? 'active' : ''}" data-action="toggle-frame-width" title="Đổi khung: Toàn trang (100%) hoặc Vừa vặn (Fit)">
                <i class="ri-expand-width-line"></i> <span class="tbl-frame-label">${frameLabel}</span>
            </button>
            <div class="tbl-divider"></div>
            <button type="button" class="tbl-btn" data-action="add-row" title="Thêm dòng bên dưới (Phím tắt: Enter / Tab)">
                <i class="ri-insert-row-bottom"></i> <span>+ Dòng</span>
            </button>
            <button type="button" class="tbl-btn" data-action="add-col" title="Thêm cột bên phải">
                <i class="ri-insert-column-right"></i> <span>+ Cột</span>
            </button>
            <button type="button" class="tbl-btn" data-action="del-row" title="Xóa dòng hiện tại">
                <i class="ri-delete-row"></i> <span>- Dòng</span>
            </button>
            <button type="button" class="tbl-btn" data-action="del-col" title="Xóa cột hiện tại">
                <i class="ri-delete-column"></i> <span>- Cột</span>
            </button>
            <div class="tbl-divider"></div>
            <button type="button" class="tbl-btn" data-action="insert-line-below" title="Thêm dòng văn bản bên dưới bảng (Phím tắt: Shift+Enter trong ô)">
                <i class="ri-corner-down-left-line"></i> <span>+ Dòng dưới</span>
            </button>
            <button type="button" class="tbl-btn" data-action="copy-md" title="Sao chép dưới dạng Markdown table">
                <i class="ri-file-copy-line"></i>
            </button>
            <button type="button" class="tbl-btn danger" data-action="delete" title="Xóa toàn bộ bảng">
                <i class="ri-delete-bin-line"></i>
            </button>
        </div>
        <div class="table-scroll-wrapper">
            <div class="table-wrap-inner">
                <div class="table-resize-guide"></div>
                <table class="word-table ${tableData.hasHeader ? 'has-header' : ''} ${tableData.isFullWidth ? 'is-fullwidth' : 'is-fit'}">
                    <colgroup></colgroup>
                    <tbody></tbody>
                </table>
                <div class="table-corner-resizer" title="Kéo để điều chỉnh kích thước khung bảng (như Word)"><i class="ri-drag-move-fill"></i></div>
            </div>
        </div>
        <button type="button" class="table-quick-add-col-btn" data-action="add-col-direct" title="Thêm cột mới">+</button>
        <button type="button" class="table-quick-add-row-btn" data-action="add-row-direct" title="Thêm dòng mới">+</button>
    `;

    const tableWrapInner = container.querySelector('.table-wrap-inner');
    const tbody = container.querySelector('tbody');
    const colgroup = container.querySelector('colgroup');
    const tableEl = container.querySelector('table');
    const guide = container.querySelector('.table-resize-guide');
    const cornerResizer = container.querySelector('.table-corner-resizer');
    let activeCell = null;

    function applyTableWidth() {
        if (tableData.tableWidth && tableData.tableWidth !== '100%' && tableData.tableWidth !== 'max-content') {
            tableEl.style.width = tableData.tableWidth;
            tableWrapInner.style.width = tableData.tableWidth;
            tableEl.classList.remove('is-fullwidth', 'is-fit');
        } else if (!tableData.isFullWidth) {
            tableEl.style.width = 'max-content';
            tableWrapInner.style.width = 'max-content';
            tableEl.classList.remove('is-fullwidth');
            tableEl.classList.add('is-fit');
        } else {
            tableEl.style.width = '100%';
            tableWrapInner.style.width = '100%';
            tableEl.classList.add('is-fullwidth');
            tableEl.classList.remove('is-fit');
        }
    }

    applyTableWidth();

    function syncDataFromDom() {
        const rows = [];
        const rowHeights = [];
        tbody.querySelectorAll('tr').forEach(tr => {
            rowHeights.push(tr.style.height || '');
            const rowData = [];
            tr.querySelectorAll('th, td').forEach(cell => {
                const clone = cell.cloneNode(true);
                clone.querySelectorAll('.col-resizer, .table-resize-guide, .table-corner-resizer').forEach(el => el.remove());
                rowData.push(clone.innerHTML.trim());
            });
            if (rowData.length > 0) rows.push(rowData);
        });
        tableData.rows = rows;
        tableData.rowHeights = rowHeights;

        // Lưu kích thước cột
        const colWidths = [];
        const cols = colgroup.querySelectorAll('col');
        if (cols.length > 0) {
            cols.forEach(col => colWidths.push(col.style.width || ''));
        }
        tableData.colWidths = colWidths;
        tableData.tableWidth = tableEl.style.width || (tableData.isFullWidth ? '100%' : 'max-content');
    }

    function renderRows() {
        const numCols = tableData.rows[0] ? tableData.rows[0].length : 1;

        const hasCustomWidths = Array.isArray(tableData.colWidths) && tableData.colWidths.some(w => w && w !== 'auto' && w !== '');
        tableEl.classList.toggle('has-custom-col-widths', hasCustomWidths);

        // Render colgroup
        colgroup.innerHTML = '';
        for (let i = 0; i < numCols; i++) {
            const col = document.createElement('col');
            if (hasCustomWidths && tableData.colWidths[i]) {
                col.style.width = tableData.colWidths[i];
            }
            colgroup.appendChild(col);
        }

        tbody.innerHTML = '';
        tableData.rows.forEach((row, rIdx) => {
            const tr = document.createElement('tr');
            if (tableData.rowHeights && tableData.rowHeights[rIdx]) {
                tr.style.height = tableData.rowHeights[rIdx];
            }
            row.forEach((cellVal, cIdx) => {
                const isHeader = tableData.hasHeader && rIdx === 0;
                const cell = document.createElement(isHeader ? 'th' : 'td');
                cell.contentEditable = 'true';
                cell.setAttribute('data-placeholder', isHeader ? `Tiêu đề ${cIdx + 1}` : 'Nội dung...');
                cell.innerHTML = cellVal || '';

                // Thêm thanh kéo chỉnh độ rộng cột ở hàng đầu tiên (như Word)
                if (rIdx === 0) {
                    const resizer = document.createElement('div');
                    resizer.className = 'col-resizer' + (cIdx === numCols - 1 ? ' is-last-col' : '');
                    resizer.contentEditable = 'false';
                    resizer.title = 'Kéo để chỉnh độ rộng cột (như Word)';

                    resizer.addEventListener('mousedown', (e) => {
                        e.preventDefault();
                        e.stopPropagation();

                        resizer.classList.add('is-resizing');
                        const startX = e.pageX;

                        // Chuyển toàn bộ các cột sang độ rộng pixel thực tế
                        const cols = Array.from(colgroup.querySelectorAll('col'));
                        const thCells = Array.from(tr.children);
                        const initialWidths = thCells.map(th => th.getBoundingClientRect().width);
                        cols.forEach((col, idx) => {
                            col.style.width = `${initialWidths[idx]}px`;
                        });
                        const initialColWidth = initialWidths[cIdx];
                        const initialTableWidth = tableEl.getBoundingClientRect().width;
                        tableEl.style.width = `${initialTableWidth}px`;
                        tableWrapInner.style.width = `${initialTableWidth}px`;
                        tableEl.classList.remove('is-fullwidth', 'is-fit');
                        tableEl.classList.add('has-custom-col-widths');
                        tableData.isFullWidth = false;

                        // Hiển thị đường gióng dọc
                        guide.style.display = 'block';
                        guide.style.top = '0';
                        guide.style.height = `${tableEl.offsetHeight}px`;
                        guide.style.left = `${cell.offsetLeft + cell.offsetWidth}px`;

                        function onMouseMove(moveEvent) {
                            const deltaX = moveEvent.pageX - startX;
                            const newWidth = Math.max(45, initialColWidth + deltaX);
                            cols[cIdx].style.width = `${newWidth}px`;

                            // Cập nhật tổng độ rộng bảng
                            let totalW = 0;
                            cols.forEach(c => {
                                totalW += parseFloat(c.style.width) || 50;
                            });
                            tableEl.style.width = `${totalW}px`;
                            tableWrapInner.style.width = `${totalW}px`;

                            // Cập nhật vị trí đường gióng
                            guide.style.left = `${cell.offsetLeft + cell.offsetWidth}px`;
                            guide.style.height = `${tableEl.offsetHeight}px`;
                        }

                        function onMouseUp() {
                            resizer.classList.remove('is-resizing');
                            guide.style.display = 'none';
                            document.removeEventListener('mousemove', onMouseMove);
                            document.removeEventListener('mouseup', onMouseUp);
                            syncDataFromDom();
                            const frameBtn = container.querySelector('[data-action="toggle-frame-width"]');
                            if (frameBtn) {
                                frameBtn.classList.remove('active');
                                const label = frameBtn.querySelector('.tbl-frame-label');
                                if (label) label.textContent = 'Khung: ' + Math.round(tableEl.getBoundingClientRect().width) + 'px';
                            }
                            triggerSave();
                        }

                        document.addEventListener('mousemove', onMouseMove);
                        document.addEventListener('mouseup', onMouseUp);
                    });

                    cell.appendChild(resizer);
                }

                cell.addEventListener('focus', () => {
                    activeCell = cell;
                });

                cell.addEventListener('input', (e) => {
                    tryAutoConvertInlineCodeOnInput(cell, e);
                    triggerSave();
                });

                cell.addEventListener('keydown', (e) => {
                    if (e.key === 'Tab') {
                        e.preventDefault();
                        const allCells = Array.from(tbody.querySelectorAll('th, td'));
                        const curIdx = allCells.indexOf(cell);
                        if (!e.shiftKey) {
                            if (curIdx < allCells.length - 1) {
                                allCells[curIdx + 1].focus();
                            } else {
                                addRow();
                                const updatedCells = Array.from(tbody.querySelectorAll('th, td'));
                                if (updatedCells[curIdx + 1]) {
                                    updatedCells[curIdx + 1].focus();
                                }
                            }
                        } else {
                            if (curIdx > 0) {
                                allCells[curIdx - 1].focus();
                            }
                        }
                    } else if (e.key === 'Enter') {
                        if (e.shiftKey || e.ctrlKey || e.metaKey) {
                            e.preventDefault();
                            insertLineBelowTable();
                        } else {
                            e.preventDefault();
                            const trEl = cell.parentElement;
                            const cellIdx = Array.from(trEl.children).indexOf(cell);
                            const nextTr = trEl.nextElementSibling;
                            if (nextTr && nextTr.children[cellIdx]) {
                                nextTr.children[cellIdx].focus();
                            } else {
                                addRow();
                                const newNextTr = trEl.nextElementSibling;
                                if (newNextTr && newNextTr.children[cellIdx]) {
                                    newNextTr.children[cellIdx].focus();
                                }
                            }
                        }
                    } else if (e.key === 'ArrowDown') {
                        const trEl = cell.parentElement;
                        const nextTr = trEl.nextElementSibling;
                        if (!nextTr) {
                            e.preventDefault();
                            insertOrFocusLineBelowTable();
                        }
                    }
                });

                tr.appendChild(cell);
            });
            tbody.appendChild(tr);
        });
    }

    // Nút kéo chỉnh khung bảng góc dưới bên phải (Word-style frame adjustment cả chiều rộng lẫn chiều cao)
    cornerResizer.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        cornerResizer.classList.add('is-resizing');

        const startX = e.pageX;
        const startY = e.pageY;
        const initialTableWidth = tableEl.getBoundingClientRect().width;
        const initialTableHeight = tableEl.getBoundingClientRect().height;
        const cols = Array.from(colgroup.querySelectorAll('col'));
        const thCells = Array.from(tbody.querySelector('tr')?.children || []);
        const trs = Array.from(tbody.querySelectorAll('tr'));
        const initialColWidths = thCells.map(c => c.getBoundingClientRect().width);
        const initialRowHeights = trs.map(r => r.getBoundingClientRect().height);

        tableEl.classList.remove('is-fullwidth', 'is-fit');
        tableEl.classList.add('has-custom-col-widths');
        tableData.isFullWidth = false;

        function onMouseMove(moveEvent) {
            const deltaX = moveEvent.pageX - startX;
            const deltaY = moveEvent.pageY - startY;

            // Chỉnh chiều rộng bảng và cột theo trục X
            const newTableWidth = Math.max(160, initialTableWidth + deltaX);
            tableEl.style.width = `${newTableWidth}px`;
            tableWrapInner.style.width = `${newTableWidth}px`;

            const ratioX = newTableWidth / initialTableWidth;
            cols.forEach((col, idx) => {
                const nw = Math.max(36, Math.round(initialColWidths[idx] * ratioX));
                col.style.width = `${nw}px`;
            });

            // Chỉnh chiều cao khung hàng theo trục Y (như Word)
            if (initialTableHeight > 0 && trs.length > 0) {
                const newTableHeight = Math.max(trs.length * 20, initialTableHeight + deltaY);
                const ratioY = newTableHeight / initialTableHeight;
                trs.forEach((tr, idx) => {
                    const nh = Math.max(20, Math.round(initialRowHeights[idx] * ratioY));
                    tr.style.height = `${nh}px`;
                });
            }
        }

        function onMouseUp() {
            cornerResizer.classList.remove('is-resizing');
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
            syncDataFromDom();
            const frameBtn = container.querySelector('[data-action="toggle-frame-width"]');
            if (frameBtn) {
                frameBtn.classList.remove('active');
                const label = frameBtn.querySelector('.tbl-frame-label');
                if (label) label.textContent = 'Khung: ' + Math.round(tableEl.getBoundingClientRect().width) + 'px';
            }
            triggerSave();
        }

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
    });

    // Double-click góc kéo để thu gọn chiều cao bảng về sát khít nội dung
    cornerResizer.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        tbody.querySelectorAll('tr').forEach(tr => tr.style.height = '');
        tableData.rowHeights = [];
        syncDataFromDom();
        triggerSave();
        showToast('📏 Đã thu gọn chiều cao bảng vừa khít nội dung!');
    });

    function addRow() {
        syncDataFromDom();
        const numCols = tableData.rows[0] ? tableData.rows[0].length : 3;
        const newRow = new Array(numCols).fill('');
        let insertIndex = tableData.rows.length;
        if (activeCell) {
            const curTr = activeCell.parentElement;
            const curIdx = Array.from(tbody.children).indexOf(curTr);
            if (curIdx >= 0) insertIndex = curIdx + 1;
        }
        tableData.rows.splice(insertIndex, 0, newRow);
        renderRows();
        triggerSave();
        const trs = tbody.children;
        if (trs[insertIndex] && trs[insertIndex].children[0]) {
            trs[insertIndex].children[0].focus();
        }
    }

    function addCol() {
        syncDataFromDom();
        let insertColIdx = tableData.rows[0] ? tableData.rows[0].length : 1;
        if (activeCell) {
            const curTr = activeCell.parentElement;
            insertColIdx = Array.from(curTr.children).indexOf(activeCell) + 1;
        }
        tableData.rows.forEach(r => r.splice(insertColIdx, 0, ''));
        if (tableData.colWidths && tableData.colWidths.length > 0) {
            tableData.colWidths.splice(insertColIdx, 0, '');
        }
        renderRows();
        triggerSave();
    }

    function delRow() {
        syncDataFromDom();
        if (tableData.rows.length <= 1) {
            showToast('Bảng cần có ít nhất 1 dòng.');
            return;
        }
        let targetRowIdx = tableData.rows.length - 1;
        if (activeCell) {
            const curTr = activeCell.parentElement;
            targetRowIdx = Array.from(tbody.children).indexOf(curTr);
        }
        tableData.rows.splice(targetRowIdx, 1);
        renderRows();
        triggerSave();
    }

    function delCol() {
        syncDataFromDom();
        const currentCols = tableData.rows[0] ? tableData.rows[0].length : 1;
        if (currentCols <= 1) {
            showToast('Bảng cần có ít nhất 1 cột.');
            return;
        }
        let targetColIdx = currentCols - 1;
        if (activeCell) {
            const curTr = activeCell.parentElement;
            targetColIdx = Array.from(curTr.children).indexOf(activeCell);
        }
        tableData.rows.forEach(r => r.splice(targetColIdx, 1));
        if (tableData.colWidths && tableData.colWidths.length > 0) {
            tableData.colWidths.splice(targetColIdx, 1);
        }
        renderRows();
        triggerSave();
    }

    function toggleHeader() {
        syncDataFromDom();
        tableData.hasHeader = !tableData.hasHeader;
        tableEl.classList.toggle('has-header', tableData.hasHeader);
        const headerBtn = container.querySelector('[data-action="toggle-header"]');
        if (headerBtn) headerBtn.classList.toggle('active', tableData.hasHeader);
        renderRows();
        triggerSave();
    }

    function toggleFrameWidth() {
        syncDataFromDom();
        tableData.isFullWidth = !tableData.isFullWidth;
        const cols = Array.from(colgroup.querySelectorAll('col'));
        const frameBtn = container.querySelector('[data-action="toggle-frame-width"]');
        const label = frameBtn ? frameBtn.querySelector('.tbl-frame-label') : null;

        if (tableData.isFullWidth) {
            tableEl.style.width = '100%';
            tableWrapInner.style.width = '100%';
            tableEl.classList.add('is-fullwidth');
            tableEl.classList.remove('is-fit');
            tableData.tableWidth = '100%';
            tableData.colWidths = [];
            cols.forEach(c => c.style.width = '');
            if (frameBtn) frameBtn.classList.add('active');
            if (label) label.textContent = 'Khung: 100%';
        } else {
            tableEl.style.width = 'max-content';
            tableWrapInner.style.width = 'max-content';
            tableEl.classList.remove('is-fullwidth');
            tableEl.classList.add('is-fit');
            tableData.tableWidth = 'max-content';
            if (frameBtn) frameBtn.classList.remove('active');
            if (label) label.textContent = 'Khung: Fit';
        }
        tbody.querySelectorAll('tr').forEach(tr => tr.style.height = '');
        tableData.rowHeights = [];
        triggerSave();
    }

    function copyMarkdown() {
        syncDataFromDom();
        if (tableData.rows.length === 0) return;
        const numCols = tableData.rows[0].length;
        let md = '';
        const headerRow = tableData.rows[0];
        md += '| ' + headerRow.map(c => c.replace(/<[^>]*>/g, '').trim()).join(' | ') + ' |\n';
        md += '| ' + new Array(numCols).fill('---').join(' | ') + ' |\n';
        for (let i = 1; i < tableData.rows.length; i++) {
            md += '| ' + tableData.rows[i].map(c => c.replace(/<[^>]*>/g, '').trim()).join(' | ') + ' |\n';
        }
        if (navigator.clipboard) {
            navigator.clipboard.writeText(md).then(() => {
                showToast('📋 Đã sao chép bảng dưới dạng Markdown!');
            }).catch(() => {
                showToast('Không thể sao chép vào bộ nhớ tạm.');
            });
        }
    }

    function deleteTable() {
        const wrapper = contentEl.closest('.block-wrapper');
        if (wrapper && confirm('Bạn có chắc muốn xóa bảng này không?')) {
            wrapper.remove();
            triggerSave();
        }
    }

    function insertLineBelowTable() {
        const parentWrapper = container.closest('.block-wrapper');
        if (!parentWrapper) return;
        const indent = parseInt(parentWrapper.getAttribute('data-indent') || '0', 10);
        const newBlock = createBlockElement('text', '', generateId(), indent);
        parentWrapper.parentNode.insertBefore(newBlock, parentWrapper.nextSibling);
        const c = newBlock.querySelector('.block-content');
        if (c) {
            c.focus();
            setCaretAtEnd(c);
        }
        triggerSave();
        EditorHistory.updateLastSnapshot();
    }

    function insertOrFocusLineBelowTable() {
        const parentWrapper = container.closest('.block-wrapper');
        if (!parentWrapper) return;
        const nextW = parentWrapper.nextElementSibling;
        if (nextW && nextW.querySelector('.block-content')) {
            const c = nextW.querySelector('.block-content');
            if (c.contentEditable !== 'false') {
                c.focus();
                setCaretAtStart(c);
                return;
            }
        }
        insertLineBelowTable();
    }

    container.querySelector('[data-action="toggle-header"]').addEventListener('click', (e) => {
        e.stopPropagation();
        toggleHeader();
    });
    container.querySelector('[data-action="toggle-frame-width"]').addEventListener('click', (e) => {
        e.stopPropagation();
        toggleFrameWidth();
    });
    container.querySelector('[data-action="add-row"]').addEventListener('click', (e) => {
        e.stopPropagation();
        addRow();
    });
    container.querySelector('[data-action="add-col"]').addEventListener('click', (e) => {
        e.stopPropagation();
        addCol();
    });
    container.querySelector('[data-action="del-row"]').addEventListener('click', (e) => {
        e.stopPropagation();
        delRow();
    });
    container.querySelector('[data-action="del-col"]').addEventListener('click', (e) => {
        e.stopPropagation();
        delCol();
    });
    const insertLineBelowBtn = container.querySelector('[data-action="insert-line-below"]');
    if (insertLineBelowBtn) {
        insertLineBelowBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            insertLineBelowTable();
        });
    }
    container.querySelector('[data-action="copy-md"]').addEventListener('click', (e) => {
        e.stopPropagation();
        copyMarkdown();
    });
    container.querySelector('[data-action="delete"]').addEventListener('click', (e) => {
        e.stopPropagation();
        deleteTable();
    });

    const addColDirectBtn = container.querySelector('[data-action="add-col-direct"]');
    if (addColDirectBtn) {
        addColDirectBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            addCol();
        });
    }

    const addRowDirectBtn = container.querySelector('[data-action="add-row-direct"]');
    if (addRowDirectBtn) {
        addRowDirectBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            addRow();
        });
    }

    renderRows();
    contentEl.innerHTML = '';
    contentEl.appendChild(container);
}

window.renderTableBlock = renderTableBlock;
window.renderMathBlock = renderMathBlock;
window.sanitizeLatexForKatex = sanitizeLatexForKatex;

function escapeHtml(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function escapeJs(str) {
    if (!str) return '';
    return str.replace(/'/g, "\\'").replace(/"/g, '\\"');
}

window.vocab = vocab;
window.openPage = openPage;
window.app = app;
window.closeMobileSidebar = closeMobileSidebar;
window.openMobileSidebar = openMobileSidebar;


