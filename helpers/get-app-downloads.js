/**
 * Copyright (c) Forward Email LLC
 * SPDX-License-Identifier: BUSL-1.1
 */

// Checked-in snapshot of a real release, used when GitHub and the Redis cache
// are both unavailable at render time. Tagged download URLs are immutable, so
// every link in the snapshot keeps working even after newer releases ship; the
// worst case is offering a slightly older version rather than a page whose
// every button dumps the visitor on the /releases listing.
// Refresh it with: node scripts/update-mail-app-release-fallback.js
const QRCode = require('qrcode');
const FALLBACK_RELEASE = require('../config/mail-app-release-fallback.json');

// Which stores and package managers carry the app, and whether each is
// live yet, plus the signing and provenance facts the verify section shows.
const CHANNELS = require('../config/mail-app-channels');

const config = require('#config');
const logger = require('#helpers/logger');

// Repository the desktop and mobile apps are released from.
// <https://github.com/forwardemail/mail.forwardemail.net>
const { REPO_URL } = CHANNELS;
const LATEST_RELEASE_URL = `${REPO_URL}/releases/latest`;
const ALL_RELEASES_URL = `${REPO_URL}/releases`;

// Assets that are part of the release but are not something a visitor
// installs, so they never appear in a platform list:
//
//   *.sig             Tauri updater signatures, consumed by the auto updater
//   *.app.tar.gz      the macOS updater payload, not a mountable disk image
//   *.aab             an Android App Bundle, only Google Play can install one
//   latest.json       the Tauri updater manifest
//   SHA256SUMS.txt    linked on its own from the verification section
//   install.sh/.ps1   the terminal client's installers, shown as commands
//                     (the cli-install-* channels) rather than as files
const HIDDEN_ASSET = [
  /\.sig$/i,
  /\.app\.tar\.gz$/i,
  /\.aab$/i,
  /^latest\.json$/i,
  /^sha256sums\.txt$/i,
  /^install\.(sh|ps1)$/i
];

// The download matrix. Order within a group is the order it renders in, and
// the first entry of each group is the one offered as that platform's default.
//
// Each entry matches on the asset filename rather than on content type,
// because the release uploads several formats that share a content type.
// `arch` is the label shown to a visitor, so it uses the name the platform
// itself uses (Apple Silicon, not aarch64) while `match` keeps the build's
// own spelling.
const MATRIX = [
  // ---- desktop ----
  {
    group: 'desktop',
    platform: 'macos',
    format: 'dmg',
    arch: 'appleSilicon',
    match: /_aarch64\.dmg$/i
  },
  {
    group: 'desktop',
    platform: 'macos',
    format: 'dmg',
    arch: 'intel',
    match: /_x64\.dmg$/i
  },
  {
    group: 'desktop',
    platform: 'windows',
    format: 'exe',
    arch: 'x64',
    match: /_x64-setup\.exe$/i
  },
  {
    group: 'desktop',
    platform: 'windows',
    format: 'exe',
    arch: 'arm64',
    match: /_arm64-setup\.exe$/i
  },
  {
    group: 'desktop',
    platform: 'windows',
    format: 'msi',
    arch: 'x64',
    match: /_x64_en-us\.msi$/i
  },
  {
    group: 'desktop',
    platform: 'linux',
    format: 'appimage',
    arch: 'x64',
    match: /_amd64\.appimage$/i
  },
  {
    group: 'desktop',
    platform: 'linux',
    format: 'deb',
    arch: 'x64',
    match: /_amd64\.deb$/i
  },
  {
    group: 'desktop',
    platform: 'linux',
    format: 'deb',
    arch: 'arm64',
    match: /_arm64\.deb$/i
  },
  {
    group: 'desktop',
    platform: 'linux',
    format: 'rpm',
    arch: 'x64',
    match: /\.x86_64\.rpm$/i
  },
  {
    group: 'desktop',
    platform: 'linux',
    format: 'rpm',
    arch: 'arm64',
    match: /\.aarch64\.rpm$/i
  },
  {
    group: 'desktop',
    platform: 'linux',
    format: 'snap',
    arch: 'x64',
    match: /_amd64\.snap$/i
  },
  {
    group: 'desktop',
    platform: 'linux',
    format: 'snap',
    arch: 'arm64',
    match: /_arm64\.snap$/i
  },
  // ---- mobile ----
  // The two apk matchers are mutually exclusive, since the F-Droid build ends
  // in _fdroid.apk and never in _android.apk, so this order is purely the
  // order they render in and which one the hero offers.
  {
    group: 'mobile',
    platform: 'android',
    format: 'apk',
    arch: 'universal',
    match: /_android\.apk$/i
  },
  {
    group: 'mobile',
    platform: 'android',
    format: 'fdroid',
    arch: 'universal',
    match: /_fdroid\.apk$/i
  },
  {
    group: 'mobile',
    platform: 'ios',
    format: 'ipa',
    arch: 'universal',
    match: /_ios\.ipa$/i
  },
  // ---- terminal ----
  // The `forwardemail` command's standalone executables, one per system and
  // CPU, gzipped. The arch keys name both, since they share one card.
  {
    group: 'terminal',
    platform: 'terminal',
    format: 'cli',
    arch: 'macosAppleSilicon',
    match: /^forwardemail-darwin-arm64\.gz$/i
  },
  {
    group: 'terminal',
    platform: 'terminal',
    format: 'cli',
    arch: 'macosIntel',
    match: /^forwardemail-darwin-x64\.gz$/i
  },
  {
    group: 'terminal',
    platform: 'terminal',
    format: 'cli',
    arch: 'linuxX64',
    match: /^forwardemail-linux-x64\.gz$/i
  },
  {
    group: 'terminal',
    platform: 'terminal',
    format: 'cli',
    arch: 'linuxArm64',
    match: /^forwardemail-linux-arm64\.gz$/i
  },
  {
    group: 'terminal',
    platform: 'terminal',
    format: 'cli',
    arch: 'windowsX64',
    match: /^forwardemail-win-x64\.exe\.gz$/i
  },
  {
    group: 'terminal',
    platform: 'terminal',
    format: 'cli',
    arch: 'windowsArm64',
    match: /^forwardemail-win-arm64\.exe\.gz$/i
  },
  // ---- browser extension ----
  // The webmail's companion extension, one archive per browser family. With
  // it and the desktop app, webmail in a browser signs in to any mail
  // provider. The arch keys name the browser, since they share one card.
  {
    group: 'extension',
    platform: 'extension',
    format: 'zip',
    arch: 'chromium',
    match: /^forward-email-extension-.+-chrome\.zip$/i
  },
  {
    group: 'extension',
    platform: 'extension',
    format: 'zip',
    arch: 'firefox',
    match: /^forward-email-extension-.+-firefox\.zip$/i
  }
];

// Rendering order, and which platforms sit under which heading.
const GROUPS = [
  { key: 'desktop', platforms: ['macos', 'windows', 'linux'] },
  { key: 'mobile', platforms: ['android', 'ios'] },
  { key: 'terminal', platforms: ['terminal'] },
  { key: 'extension', platforms: ['extension'] }
];

const CHANNEL_STATES = new Set(['live', 'soon', 'na']);
const KNOWN_PLATFORMS = new Set(GROUPS.flatMap((group) => group.platforms));

// Checked at load rather than at render, so a typo in the channel config
// fails the boot instead of quietly rendering a channel under no platform.
for (const channel of CHANNELS.channels) {
  if (!KNOWN_PLATFORMS.has(channel.platform)) {
    throw new TypeError(
      `Channel "${channel.key}" names unknown platform "${channel.platform}"`
    );
  }

  if (!CHANNEL_STATES.has(channel.state)) {
    throw new TypeError(
      `Channel "${channel.key}" has unknown state "${channel.state}"`
    );
  }
}

/**
 * Whether a channel is a live store (App Store, Google Play): a link to
 * install from, not a command to paste. The card shows these as buttons.
 *
 * @param {Object} channel - from config/mail-app-channels.js
 * @returns {boolean}
 */
function isStoreChannel(channel) {
  return channel.state === 'live' && Boolean(channel.url) && !channel.command;
}

/**
 * The channels a platform's card lists, in config order. "na" channels are
 * recorded in the config but never rendered.
 *
 * @param {string} platform
 * @returns {Object[]}
 */
function getChannels(platform) {
  return CHANNELS.channels.filter(
    (channel) => channel.platform === platform && channel.state !== 'na'
  );
}

/**
 * Format a byte count the way the GitHub releases page does.
 * GitHub divides by 1024 and labels the result MB, so matching that keeps the
 * figure on this page identical to the figure on the release it came from.
 *
 * @param {number} bytes
 * @returns {string|null}
 */
function formatSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }

  const mb = bytes / 1024 / 1024;
  if (mb < 1) return `${Math.round(bytes / 1024)} KB`;
  if (mb < 10) return `${mb.toFixed(2)} MB`;
  if (mb < 100) return `${mb.toFixed(1)} MB`;
  return `${Math.round(mb)} MB`;
}

/**
 * Strip GitHub's `sha256:` prefix off a digest.
 *
 * @param {string|null} digest
 * @returns {string|null}
 */
function parseDigest(digest) {
  if (typeof digest !== 'string') return null;
  const match = digest.match(/^sha256:([\da-f]{64})$/i);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Turn a release into the structure the download page renders.
 *
 * A release is published once its desktop builds pass, so a failed mobile or
 * terminal build leaves the latest release without those files. Each file the
 * latest release lacks is taken from the newest earlier release that has it
 * (`release.previous`, newest first), so a failed build keeps offering the
 * last good version instead of removing that download from the page. Such an
 * option is marked `isPrevious` and carries its own `version`.
 *
 * Called with a null release (GitHub unreachable, Redis cold, or the fetch
 * failing) it falls back to the checked-in snapshot above, so every download
 * still points directly at a real file with a real checksum rather than at
 * the /releases listing. Only the checker in get-mail-app-releases.js sees
 * the null; the fallback lives here so a fetch failure can never be mistaken
 * for a release change and broadcast.
 *
 * @param {Object|null} release - a release from getLatestMailAppRelease
 * @returns {Object}
 */
function getAppDownloads(release) {
  // The latest release, then the ones before it, keeping only those that
  // carry files. The first is the release the page presents; the rest only
  // fill in files it lacks.
  let releases = [release, ...((release && release.previous) || [])].filter(
    (r) => r && Array.isArray(r.assets) && r.assets.length > 0
  );

  // Nothing usable from GitHub (a failed fetch, or a release with no assets
  // and no earlier one to fall back to) takes the snapshot rather than
  // rendering a page of /releases links.
  if (releases.length === 0) releases = [FALLBACK_RELEASE];

  [release] = releases;

  const assets = release && Array.isArray(release.assets) ? release.assets : [];
  const isLive = assets.length > 0;
  const claimed = new Set();

  const options = MATRIX.map((entry) => {
    let source = null;
    let asset = null;
    for (const candidate of releases) {
      asset = candidate.assets.find((a) => entry.match.test(a.name));
      if (asset) {
        source = candidate;
        break;
      }
    }

    if (asset && source === release) claimed.add(asset.name);
    return {
      group: entry.group,
      platform: entry.platform,
      format: entry.format,
      arch: entry.arch,
      // Without a live release every button still goes somewhere correct, it
      // just goes to the release page rather than straight at a file.
      url: asset ? asset.browserDownloadUrl : LATEST_RELEASE_URL,
      isDirect: Boolean(asset),
      fileName: asset ? asset.name : null,
      size: asset ? formatSize(asset.size) : null,
      sizeBytes: asset ? asset.size : null,
      sha256: asset ? parseDigest(asset.digest) : null,
      // The release this file came from, which is an earlier one than the
      // page's when the latest release shipped without this file.
      version: source && source.tagName ? source.tagName : null,
      isPrevious: Boolean(source) && source !== release
    };
  }).filter((option) => option.isDirect || !isLive);

  // A release that grows a format we do not know about (an arm64 AppImage,
  // say) would otherwise be dropped without a trace. Log it so the matrix can
  // be extended rather than quietly under-reporting what shipped.
  if (isLive) {
    const unmatched = assets
      .map((a) => a.name)
      .filter(
        (name) =>
          !claimed.has(name) && !HIDDEN_ASSET.some((re) => re.test(name))
      );
    if (unmatched.length > 0) {
      logger.warn(
        'Release assets are not covered by the download matrix and are not shown on /download',
        { extra: { unmatched, tagName: release && release.tagName } }
      );
    }
  }

  const groups = GROUPS.map((group) => ({
    key: group.key,
    platforms: group.platforms
      .map((platform) => {
        const platformOptions = options.filter((o) => o.platform === platform);
        return {
          key: platform,
          options: platformOptions,
          // What the hero offers when this is the detected platform.
          recommended: platformOptions[0] || null,
          channels: getChannels(platform),
          // False only while the config says this platform's installers are
          // not code-signed yet; the card carries the SmartScreen note then.
          signed: CHANNELS.signing[platform] !== false,
          // Signed with a certificate SmartScreen does not trust yet
          smartScreen: CHANNELS.signing[platform] === 'reputation'
        };
      })
      // A platform with a live store (App Store, Google Play) keeps its card
      // and store button even when no release carries a file for it, so a
      // failed build never hides the way to install the app.
      .filter(
        (platform) =>
          platform.options.length > 0 ||
          platform.channels.some((channel) => isStoreChannel(channel))
      )
  })).filter((group) => group.platforms.length > 0);

  const sums = assets.find((a) => /^sha256sums\.txt$/i.test(a.name));

  // The self-hosted F-Droid repository is both an Android channel and a
  // verification item (its index is signed with its own key), so the verify
  // section reads it from here rather than digging through the platforms.
  const fdroid = CHANNELS.channels.find(
    (channel) => channel.key === 'fdroid-repo' && channel.state !== 'na'
  );

  return {
    isLive,
    version: release && release.tagName ? release.tagName : null,
    publishedAt: release && release.publishedAt ? release.publishedAt : null,
    releaseUrl:
      release && release.htmlUrl ? release.htmlUrl : LATEST_RELEASE_URL,
    allReleasesUrl: ALL_RELEASES_URL,
    repoUrl: REPO_URL,
    checksumsUrl: sums ? sums.browserDownloadUrl : LATEST_RELEASE_URL,
    verify: {
      minisign: CHANNELS.verify.minisign,
      provenance: CHANNELS.verify.provenance,
      fdroid: fdroid || null
    },
    groups,
    // Flat list, so the client side can find a platform's default without
    // walking the group structure.
    options
  };
}

//
// The store a phone installs the app from, going by its user agent: the
// App Store for an iPhone or iPad, Google Play for Android (each only once
// its channel is live).  An iPad that says it is a Mac is told apart in the
// browser (see assets/js/download.js).
//
const STORES = {};
for (const [platform, key] of [
  ['android', 'google-play'],
  ['ios', 'app-store']
]) {
  const channel = CHANNELS.channels.find(
    (channel) => channel.key === key && channel.state === 'live' && channel.url
  );
  if (channel)
    STORES[platform] = { platform, name: channel.name, url: channel.url };
}

function getMobileStore(userAgent) {
  const ua = typeof userAgent === 'string' ? userAgent : '';
  // (every Android user agent says Linux too, none says iPhone)
  if (/android/i.test(ua)) return STORES.android || null;
  if (/iphone|ipad|ipod/i.test(ua)) return STORES.ios || null;
  return null;
}

//
// What the QR codes on the website hold: the download page, asked to send
// the phone that scans it on to its store (see the route of /download).
// One image for every page, made once.
//
const AUTO_DETECT_URL = `${config.urls.web}/download?auto_detect=1`;
let qrCode;
function getQrCode() {
  if (!qrCode)
    qrCode = QRCode.toDataURL(AUTO_DETECT_URL, { margin: 1, width: 240 }).catch(
      (err) => {
        qrCode = null;
        logger.error(err);
        return null;
      }
    );
  return qrCode;
}

module.exports = getAppDownloads;
module.exports.getAppDownloads = getAppDownloads;
module.exports.formatSize = formatSize;
module.exports.getMobileStore = getMobileStore;
module.exports.getQrCode = getQrCode;
module.exports.STORES = STORES;
module.exports.AUTO_DETECT_URL = AUTO_DETECT_URL;
module.exports.LATEST_RELEASE_URL = LATEST_RELEASE_URL;
module.exports.ALL_RELEASES_URL = ALL_RELEASES_URL;
