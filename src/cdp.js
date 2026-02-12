/**
 * CDP Connector — Chrome DevTools Protocol client for Discord
 * 
 * Connects to Discord's remote debugging port via WebSocket.
 * Discovers the main chat page target and provides script evaluation.
 * Includes auto-reconnect with exponential backoff.
 */

const http = require('http');
const WebSocket = require('ws');
const EventEmitter = require('events');

class CDPConnector extends EventEmitter {
    constructor(port = 9222, host = '127.0.0.1') {
        super();
        this.port = port;
        this.host = host;
        this.ws = null;
        this.msgId = 1;
        this.pending = new Map(); // id -> { resolve, reject }
        this.connected = false;
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 20;
        this.reconnectTimer = null;
    }

    /**
     * Fetch the list of debuggable targets from CDP
     */
    async getTargets() {
        return new Promise((resolve, reject) => {
            const req = http.get(`http://${this.host}:${this.port}/json`, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(data));
                    } catch (e) {
                        reject(new Error('Failed to parse CDP targets'));
                    }
                });
            });
            req.on('error', reject);
            req.setTimeout(5000, () => {
                req.destroy();
                reject(new Error('Timeout fetching CDP targets'));
            });
        });
    }

    /**
     * Find the main Discord chat page target
     */
    async findDiscordTarget() {
        const targets = await this.getTargets();
        // Look for the main Discord page (not devtools, not service worker)
        const discordPage = targets.find(t =>
            t.type === 'page' &&
            (t.url.includes('discord.com') || t.url.includes('discordapp.com'))
        );
        if (!discordPage) {
            // Fallback: find any page target
            const anyPage = targets.find(t => t.type === 'page');
            if (anyPage) return anyPage;
            throw new Error('No Discord page target found. Is Discord running?');
        }
        return discordPage;
    }

    /**
     * Connect to the Discord target via WebSocket
     */
    async connect() {
        const target = await this.findDiscordTarget();
        const wsUrl = target.webSocketDebuggerUrl;

        if (!wsUrl) {
            throw new Error('No WebSocket debugger URL available for target');
        }

        return new Promise((resolve, reject) => {
            this.ws = new WebSocket(wsUrl);

            this.ws.on('open', () => {
                this.connected = true;
                this.reconnectAttempts = 0;
                console.log(`[CDP] Connected to Discord (${target.url})`);
                this.emit('connected');
                resolve();
            });

            this.ws.on('message', (data) => {
                try {
                    const msg = JSON.parse(data.toString());

                    // Handle responses to our commands
                    if (msg.id && this.pending.has(msg.id)) {
                        const { resolve, reject } = this.pending.get(msg.id);
                        this.pending.delete(msg.id);
                        if (msg.error) {
                            reject(new Error(msg.error.message));
                        } else {
                            resolve(msg.result);
                        }
                    }

                    // Forward events
                    if (msg.method) {
                        this.emit('cdp-event', msg);
                    }
                } catch (e) {
                    // Ignore parse errors
                }
            });

            this.ws.on('close', () => {
                this.connected = false;
                console.log('[CDP] Disconnected from Discord');
                this.emit('disconnected');
                this._scheduleReconnect();
            });

            this.ws.on('error', (err) => {
                if (!this.connected) {
                    reject(err);
                } else {
                    console.error('[CDP] WebSocket error:', err.message);
                }
            });
        });
    }

    /**
     * Schedule a reconnection attempt with exponential backoff
     */
    _scheduleReconnect() {
        if (this.reconnectAttempts >= this.maxReconnectAttempts) {
            console.error('[CDP] Max reconnection attempts reached');
            this.emit('failed');
            return;
        }

        const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
        this.reconnectAttempts++;
        console.log(`[CDP] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})...`);

        this.reconnectTimer = setTimeout(async () => {
            try {
                await this.connect();
                this.emit('reconnected');
            } catch (err) {
                console.error(`[CDP] Reconnection failed: ${err.message}`);
                this._scheduleReconnect();
            }
        }, delay);
    }

    /**
     * Send a CDP command and wait for the response
     */
    async send(method, params = {}) {
        if (!this.connected) throw new Error('Not connected to CDP');

        const id = this.msgId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));

            // Timeout after 10s
            setTimeout(() => {
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new Error(`CDP command timed out: ${method}`));
                }
            }, 10000);
        });
    }

    /**
     * Evaluate JavaScript in the Discord page context
     */
    async evaluate(expression, returnByValue = true) {
        const result = await this.send('Runtime.evaluate', {
            expression,
            returnByValue,
            awaitPromise: true
        });

        if (result.exceptionDetails) {
            throw new Error(
                `JS Error: ${result.exceptionDetails.text || result.exceptionDetails.exception?.description || 'Unknown'}`
            );
        }

        return result.result?.value;
    }

    /**
     * Enable Runtime domain (needed for some CDP features)
     */
    async enableRuntime() {
        await this.send('Runtime.enable');
    }

    /**
     * Disconnect from CDP
     */
    disconnect() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        this.connected = false;
        this.pending.clear();
    }
}

module.exports = CDPConnector;
