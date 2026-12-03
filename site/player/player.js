
import './00-kernel.js';
import './00-runtime.js';
import './18-platform.js';
import './01-theme-reader-shell.js';
import './02-live-caption-wasm.js';
import './03-native-asr-service-worker.js';
import './04-local-audio-plugin-host.js';
import './05-transport-transcript-nav.js';
import './06-catalog-feeds-search.js';
import './07-routes-pages.js';
import './08-study-ai.js';
import './09-player-integration.js';
import './10-desktop-bridge-tail.js';
import './11-motion.js';
import './12-subtitle.js';
import './13-theme.js';
import './14-transport.js';
import './15-store.js';
import './16-mobile-gestures.js';
import './17-mobile-nav.js';
import './19-motion-physics.js';
import './20-radio.js';
import { initMobileGestures } from './16-mobile-gestures.js';
import { initMobileNav } from './17-mobile-nav.js';

import { initPlayer } from './04-local-audio-plugin-host.js';
import { initXai } from './10-desktop-bridge-tail.js';
import { initRadio } from './20-radio.js';

initMobileGestures();
initMobileNav();
initPlayer();
initRadio();
initXai();
