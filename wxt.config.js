import { defineConfig } from 'wxt';

const browserSpecificManifest = {
  firefox: {
    permissions: ['tabs', 'scripting', 'storage', 'webNavigation'],
    browser_specific_settings: {
      gecko: {
        id: 'birdman@lanmower',
        strict_min_version: '128.0',
        data_collection_permissions: { required: ['none'] },
      },
    },
  },
  chromium: {
    permissions: ['debugger', 'tabs', 'scripting', 'storage', 'offscreen'],
    minimum_chrome_version: '118',
  },
};

export default defineConfig({
  manifest: ({ browser }) => ({
    name: 'Birdman',
    description: 'Lets one tab orchestrate every other tab in the browser through the Chrome DevTools Protocol.',
    host_permissions: ['<all_urls>'],
    action: { default_title: 'Toggle this tab as the Birdman orchestrator' },
    ...browserSpecificManifest[browser === 'firefox' ? 'firefox' : 'chromium'],
  }),
  zip: {
    excludeSources: ['runs/**', 'sources/**', '.playwriter/**', '.output/**', '.wxt/**'],
  },
});
