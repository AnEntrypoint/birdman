import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { createDebuggerBackend } from '../lib/debugger-backend.js';
import { directFetcher, offscreenFetcher } from '../lib/fetch-runner.js';
import { startOrchestrator } from '../lib/orchestrator.js';
import { startRemoteControl } from '../lib/remote-control.js';
import { directRunner, offscreenRunner } from '../lib/remote-runner.js';
import { createWebExtBackend } from '../lib/webext-backend.js';

export default defineBackground({
  persistent: true,
  main() {
    const hasDebugger = typeof browser.debugger?.attach === 'function';
    let remote = null;
    const orchestrator = startOrchestrator(hasDebugger ? createDebuggerBackend() : createWebExtBackend(), {
      interceptClick: () => remote.interceptClick(),
      fetcher: import.meta.env.FIREFOX ? directFetcher() : offscreenFetcher(),
    });
    remote = startRemoteControl(orchestrator, import.meta.env.FIREFOX ? directRunner : offscreenRunner);
  },
});
