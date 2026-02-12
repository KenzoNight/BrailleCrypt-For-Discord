/**
 * Discord Injection Script
 * 
 * This JavaScript runs INSIDE Discord's renderer process via CDP.
 * It must be self-contained — no require() or imports.
 * 
 * Incorporates Gemini's stability recommendations:
 * - Role-based selectors instead of obfuscated class names
 * - Watchdog for MutationObserver re-attachment on channel switch
 * - Shadow overlay for decrypted text (avoids React fiber conflicts)
 * - Simulated input/change events + typing delay
 * - Anti-detection: natural typing cadence
 */

function buildInjectionScript(passphrase, prefix = '⠓⠑', pbkdf2Iterations = 600000) {
    // The entire script is a string that will be eval'd inside Discord
    return `
(async function() {
    'use strict';

    // ═══════════════════════════════════════════════════════════════
    // CRYPTO — Self-contained AES-256-GCM using Web Crypto API
    // ═══════════════════════════════════════════════════════════════

    const PASSPHRASE = ${JSON.stringify(passphrase)};
    const PREFIX = ${JSON.stringify(prefix)};
    const PBKDF2_ITERATIONS = ${pbkdf2Iterations};
    const BRAILLE_BASE = 0x2800;
    const SALT_LEN = 16;
    const IV_LEN = 12;
    const TAG_LEN = 16; // AES-GCM default tag is appended to ciphertext by SubtleCrypto

    function bytesToBraille(buf) {
        const arr = new Uint8Array(buf);
        let s = '';
        for (let i = 0; i < arr.length; i++) {
            s += String.fromCodePoint(BRAILLE_BASE + arr[i]);
        }
        return s;
    }

    function brailleToBytes(str) {
        const bytes = [];
        for (const ch of str) {
            const code = ch.codePointAt(0);
            if (code < BRAILLE_BASE || code > BRAILLE_BASE + 255) return null;
            bytes.push(code - BRAILLE_BASE);
        }
        return new Uint8Array(bytes).buffer;
    }

    async function deriveKey(passphrase, salt) {
        const enc = new TextEncoder();
        const keyMaterial = await crypto.subtle.importKey(
            'raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']
        );
        return crypto.subtle.deriveKey(
            { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-512' },
            keyMaterial,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt']
        );
    }

    async function encryptMessage(plaintext) {
        const enc = new TextEncoder();
        const salt = crypto.getRandomValues(new Uint8Array(SALT_LEN));
        const iv = crypto.getRandomValues(new Uint8Array(IV_LEN));
        const key = await deriveKey(PASSPHRASE, salt);

        const cipherBuf = await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv },
            key,
            enc.encode(plaintext)
        );
        // SubtleCrypto appends the 16-byte tag to the ciphertext

        // Combine: salt + iv + ciphertext+tag
        const combined = new Uint8Array(SALT_LEN + IV_LEN + cipherBuf.byteLength);
        combined.set(salt, 0);
        combined.set(iv, SALT_LEN);
        combined.set(new Uint8Array(cipherBuf), SALT_LEN + IV_LEN);

        return PREFIX + bytesToBraille(combined.buffer);
    }

    async function decryptMessage(brailleMsg) {
        try {
            if (!brailleMsg.startsWith(PREFIX)) return null;
            const payload = brailleMsg.slice(PREFIX.length);
            const combined = brailleToBytes(payload);
            if (!combined) return null;

            const buf = new Uint8Array(combined);
            if (buf.length < SALT_LEN + IV_LEN + TAG_LEN + 1) return null;

            const salt = buf.slice(0, SALT_LEN);
            const iv = buf.slice(SALT_LEN, SALT_LEN + IV_LEN);
            const cipherAndTag = buf.slice(SALT_LEN + IV_LEN);

            const key = await deriveKey(PASSPHRASE, salt);
            const plainBuf = await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv },
                key,
                cipherAndTag
            );

            return new TextDecoder().decode(plainBuf);
        } catch (e) {
            return null; // Wrong key or corrupted
        }
    }

    function isEncrypted(text) {
        if (!text || !text.startsWith(PREFIX)) return false;
        const payload = text.slice(PREFIX.length);
        if (payload.length < 45) return false;
        for (const ch of payload) {
            const code = ch.codePointAt(0);
            if (code < BRAILLE_BASE || code > BRAILLE_BASE + 255) return false;
        }
        return true;
    }

    // ═══════════════════════════════════════════════════════════════
    // DOM HELPERS — Stable selectors (role-based, not class-based)
    // ═══════════════════════════════════════════════════════════════

    /**
     * Find the chat input element using stable selectors
     */
    function findChatInput() {
        // Discord's text input uses role="textbox" with contenteditable
        const textboxes = document.querySelectorAll('[role="textbox"][contenteditable="true"]');
        for (const tb of textboxes) {
            // The main chat input is typically inside a form
            if (tb.closest('form') || tb.getAttribute('data-slate-editor') === 'true') {
                return tb;
            }
        }
        // Fallback: any contenteditable textbox
        return textboxes[0] || null;
    }

    /**
     * Find the message list container using stable selectors
     */
    function findMessageList() {
        // Discord uses role="list" with data-list-id="chat-messages"
        const list = document.querySelector('[data-list-id="chat-messages"]');
        if (list) return list;
        // Fallback: ol with role="list" inside main content
        return document.querySelector('main [role="list"]') ||
               document.querySelector('[class*="scrollerInner"]');
    }

    /**
     * Get all message content elements from a container
     * Uses role="article" for message containers (stable across updates)
     */
    function getMessageElements(container) {
        if (!container) return [];
        // Each message is wrapped in role="article" with id like "chat-messages-..."
        const articles = container.querySelectorAll('[id^="chat-messages-"]');
        const results = [];
        articles.forEach(article => {
            // Find the message content span(s) inside
            const contentDivs = article.querySelectorAll('[id^="message-content-"]');
            contentDivs.forEach(div => results.push(div));
        });
        return results;
    }

    // ═══════════════════════════════════════════════════════════════
    // SHADOW OVERLAY — Decrypted text shown as overlay, not replacing DOM
    // Per Gemini: avoids React fiber mismatch errors
    // ═══════════════════════════════════════════════════════════════

    const PROCESSED_ATTR = 'data-e2e-decrypted';
    const STYLE_ID = 'e2e-decrypt-styles';

    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = \`
            .e2e-decrypted-overlay {
                color: inherit;
                font: inherit;
                line-height: inherit;
            }
            .e2e-original-cipher {
                display: none !important;
            }
            .e2e-lock-icon {
                display: inline;
                margin-right: 4px;
                font-size: 0.85em;
                opacity: 0.7;
                vertical-align: middle;
            }
            .e2e-wrapper {
                display: inline;
            }
        \`;
        document.head.appendChild(style);
    }

    /**
     * Decrypt a message element and overlay the plaintext
     */
    async function decryptElement(el) {
        if (el.getAttribute(PROCESSED_ATTR)) return;

        const text = el.textContent.trim();
        if (!isEncrypted(text)) return;

        const plaintext = await decryptMessage(text);
        if (plaintext === null) {
            // Mark as processed even if we can't decrypt (wrong key)
            el.setAttribute(PROCESSED_ATTR, 'failed');
            return;
        }

        el.setAttribute(PROCESSED_ATTR, 'true');

        // Create a wrapper that hides original and shows decrypted text
        const wrapper = document.createElement('span');
        wrapper.className = 'e2e-wrapper';

        // Lock icon
        const lock = document.createElement('span');
        lock.className = 'e2e-lock-icon';
        lock.textContent = '🔒';
        lock.title = 'End-to-End Encrypted';

        // Decrypted text overlay
        const overlay = document.createElement('span');
        overlay.className = 'e2e-decrypted-overlay';
        overlay.textContent = plaintext;

        wrapper.appendChild(lock);
        wrapper.appendChild(overlay);

        // Hide original Braille text, insert overlay after it
        // We wrap the original text nodes to hide them
        const originalSpan = document.createElement('span');
        originalSpan.className = 'e2e-original-cipher';

        // Move original children into the hidden span
        while (el.firstChild) {
            originalSpan.appendChild(el.firstChild);
        }

        el.appendChild(originalSpan);
        el.appendChild(wrapper);
    }

    // ═══════════════════════════════════════════════════════════════
    // OUTGOING MESSAGE HOOK — Intercept fetch() API calls
    // Instead of fighting Discord's event system, we monkey-patch
    // fetch() to encrypt message content at the network level.
    // Discord handles all UI/keyboard stuff normally.
    // ═══════════════════════════════════════════════════════════════

    let hookAttached = false;

    function attachInputHook() {
        if (hookAttached) return true;
        hookAttached = true;

        const MESSAGE_API_REGEX = new RegExp('/api/v\\\\d+/channels/\\\\d+/messages');

        // Monkey-patch window.fetch
        const _originalFetch = window.fetch;
        window.fetch = async function(url, options) {
            try {
                const urlStr = typeof url === 'string' ? url : url?.url || '';

                if (MESSAGE_API_REGEX.test(urlStr) && options?.method === 'POST' && options?.body) {
                    const body = JSON.parse(options.body);

                    if (body.content && body.content.trim() && !isEncrypted(body.content)) {
                        const plaintext = body.content.trim();

                        // Check size limit
                        const estimatedLen = PREFIX.length + SALT_LEN + IV_LEN + plaintext.length + TAG_LEN;
                        if (estimatedLen <= 1950) {
                            console.log('[E2E] 🔒 Encrypting outgoing message');
                            body.content = await encryptMessage(plaintext);
                            options = { ...options, body: JSON.stringify(body) };
                        } else {
                            console.warn('[E2E] Message too long to encrypt, sending plaintext');
                        }
                    }
                }
            } catch (e) {
                console.error('[E2E] Fetch intercept error:', e);
                // On any error, send the original message unmodified
            }

            return _originalFetch.apply(this, [url, options]);
        };

        // Also monkey-patch XMLHttpRequest in case Discord uses it
        const _originalXHROpen = XMLHttpRequest.prototype.open;
        const _originalXHRSend = XMLHttpRequest.prototype.send;

        XMLHttpRequest.prototype.open = function(method, url, ...args) {
            this._e2eMethod = method;
            this._e2eUrl = url;
            return _originalXHROpen.apply(this, [method, url, ...args]);
        };

        XMLHttpRequest.prototype.send = function(data) {
            if (this._e2eMethod === 'POST' && MESSAGE_API_REGEX.test(this._e2eUrl) && data) {
                try {
                    const body = JSON.parse(data);
                    if (body.content && body.content.trim() && !isEncrypted(body.content)) {
                        const plaintext = body.content.trim();
                        const estimatedLen = PREFIX.length + SALT_LEN + IV_LEN + plaintext.length + TAG_LEN;
                        if (estimatedLen <= 1950) {
                            console.log('[E2E] 🔒 Encrypting outgoing message (XHR)');
                            // XHR send is synchronous call, but we need async encryption
                            // Use a trick: abort and re-send with fetch
                            encryptMessage(plaintext).then(encrypted => {
                                body.content = encrypted;
                                _originalXHRSend.call(this, JSON.stringify(body));
                            }).catch(() => {
                                _originalXHRSend.call(this, data);
                            });
                            return;
                        }
                    }
                } catch (e) {
                    // Not JSON or not a message, pass through
                }
            }
            return _originalXHRSend.apply(this, [data]);
        };

        console.log('[E2E] ✅ Outgoing message hook attached (fetch/XHR interception)');
        return true;
    }

    // ═══════════════════════════════════════════════════════════════
    // MESSAGE OBSERVER — Watches for new messages and decrypts them
    // Watchdog re-attaches on channel switch (Gemini recommendation)
    // ═══════════════════════════════════════════════════════════════

    let currentObserver = null;
    let currentContainer = null;

    async function processAllMessages(container) {
        if (!container) return;
        const elements = getMessageElements(container);
        for (const el of elements) {
            await decryptElement(el);
        }
    }

    function attachObserver() {
        const container = findMessageList();
        if (!container) return false;

        // Already observing this exact container
        if (currentContainer === container && currentObserver) return true;

        // Disconnect old observer
        if (currentObserver) {
            currentObserver.disconnect();
            currentObserver = null;
        }

        currentContainer = container;

        // Process existing messages
        processAllMessages(container);

        // Watch for new messages
        currentObserver = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
                if (mutation.type === 'childList') {
                    mutation.addedNodes.forEach(node => {
                        if (node.nodeType === Node.ELEMENT_NODE) {
                            // Check if the added node is/contains a message
                            const contentEls = node.querySelectorAll
                                ? node.querySelectorAll('[id^="message-content-"]')
                                : [];
                            contentEls.forEach(el => decryptElement(el));

                            // Also check if the node itself is a message content
                            if (node.id && node.id.startsWith('message-content-')) {
                                decryptElement(node);
                            }
                        }
                    });
                }
                // Also handle text/attribute changes (message edits)
                if (mutation.type === 'characterData' || mutation.type === 'attributes') {
                    const el = mutation.target.nodeType === Node.ELEMENT_NODE
                        ? mutation.target
                        : mutation.target.parentElement;
                    if (el && el.closest('[id^="message-content-"]')) {
                        const msgEl = el.closest('[id^="message-content-"]');
                        msgEl.removeAttribute(PROCESSED_ATTR);
                        decryptElement(msgEl);
                    }
                }
            }
        });

        currentObserver.observe(container, {
            childList: true,
            subtree: true,
            characterData: true
        });

        console.log('[E2E] ✅ Message observer attached');
        return true;
    }

    // ═══════════════════════════════════════════════════════════════
    // WATCHDOG — Periodically checks and re-attaches hooks
    // Handles channel switches, Discord re-renders, etc.
    // ═══════════════════════════════════════════════════════════════

    function startWatchdog() {
        setInterval(() => {
            // Re-attach observer if container changed (channel switch)
            const container = findMessageList();
            if (container !== currentContainer) {
                attachObserver();
            }
        }, 2000); // Check every 2 seconds
    }

    // ═══════════════════════════════════════════════════════════════
    // INITIALIZATION
    // ═══════════════════════════════════════════════════════════════

    function init() {
        console.log('[E2E] 🔐 Discord E2E Encryption initializing...');
        injectStyles();

        // Initial attachment (may fail if page isn't ready yet)
        attachInputHook();
        attachObserver();

        // Start the watchdog for resilience
        startWatchdog();

        console.log('[E2E] 🔐 Discord E2E Encryption ACTIVE');
        console.log('[E2E] Using passphrase: ' + PASSPHRASE.substring(0, 3) + '***');
    }

    // Wait a moment for Discord to fully render
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(init, 2000));
    } else {
        setTimeout(init, 1000);
    }

})();
`;
}

module.exports = { buildInjectionScript };
