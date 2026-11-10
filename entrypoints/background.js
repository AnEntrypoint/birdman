import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { createDebuggerBackend } from '../lib/debugger-backend.js';
import { startOrchestrator } from '../lib/orchestrator.js';
import { createWebExtBackend } from '../lib/webext-backend.js';

export default defineBackground({
  persistent: true,
  main() {
    const hasDebugger = typeof browser.debugger?.attach === 'function';
    startOrchestrator(hasDebugger ? createDebuggerBackend() : createWebExtBackend());
  },
});
