import Phaser from 'phaser';
import { io } from 'socket.io-client';

const SERVER_URL = `http://${window.location.hostname}:3000`;

/* ── World constants ─────────────────────────────────────────────────── */
const GAME_W = 3840;
const GAME_H = 720;

// Ground geometry (TILE_H=120, 20% transparent at top)
const TILE_H        = 120;
const GROUND_COL_Y  = GAME_H - TILE_H + TILE_H * 0.20;  // ≈624
const GROUND_SURF_Y = GROUND_COL_Y - 2;                  // ≈622 — surface where players land

/*
 * Depth layers :
 *  -1  background
 *   0  trees (far back)
 *   1  souches / decoration
 *   2  platforms, cage
 *   3  players, crates
 *   4  NPCs
 *   5  world items
 *   8  ground tiles  ← renders OVER players (grass hides feet)
 *  10  NPC labels
 *  15  inventory HUD
 *  20+ dialog UI
 *  40+ win overlay
 */
const DEPTH = {
    BG: -1, TREE: 0, DECO: 1, PLAT: 2, PLAYER: 3, NPC: 4, ITEM: 5, GROUND: 8,
    LABEL: 10, INV: 15, DLG_BG: 20, DLG_TXT: 21, DLG_BTN: 22,
    CARD_BG: 49, CARD: 50, WIN_BG: 40, WIN_TXT: 41,
};

/* ── Native asset ratios (width/height) ──────────────────────────────── */
const R = {
    arbre    : 1323 / 961,   // wider than tall
    souche   : 342  / 199,
    cage     : 1,             // 888×888 square
    rhino    : 388  / 708,   // portrait
    zebre    : 314  / 574,   // portrait
    singe    : 388  / 572,   // portrait
    platform : 1101 / 885,
    tile     : 592  / 430,   // avg of ground tile images
    bulle    : 2480 / 3508,
    fleche   : 163  / 146,
    carteItem: 1597 / 2235,  // portrait cards
    biscuit  : 412  / 297,   // landscape
    pate     : 572  / 824,   // portrait
    paquet   : 764  / 1074,  // portrait
    caisse   : 1,              // 613×613 square
    water    : 1164 / 211,     // water bloc (landscape)
    giraffeF : 2388 / 1668,   // sprite frame (landscape)
    lionF    : 2388 / 1668,   // sprite frame (landscape)
};

// NPC display heights (then width = h * ratio)
const NPC_H = { rhino: 100, zebre: 95, singe: 85 };

// All NPC / item world positions (y = bottom at ground surface)
const POS = {
    carteRhino: { x: 420,  y: GAME_H - 360 },          // ★ PLAYER STACKING REQUIRED
    rhino     : { x: 850,  y: GROUND_SURF_Y - NPC_H.rhino / 2 },
    biscuit   : { x: 920,  y: GROUND_SURF_Y - 18 },
    carteZebre: { x: 2150, y: GAME_H - 390 },           // ★ 2-CRATE STACK REQUIRED
    zebre     : { x: 1700, y: GROUND_SURF_Y - NPC_H.zebre / 2 },
    pate      : { x: 1770, y: GROUND_SURF_Y - 18 },
    singe     : { x: 3650, y: GROUND_SURF_Y - NPC_H.singe / 2 },
    cage      : { x: 3650, y: GROUND_SURF_Y - 55 },
};

/*
 * WATER GAPS — holes in the ground where water appears.
 * Each gap: { x, w } → left edge at x, width w.
 * Ground tiles are NOT placed in these zones, and a kill zone sits at the bottom.
 */
const WATER_GAPS = [
    { x: 1050, w: 250 },   // gap 1 — tight but jumpable with running start
    { x: 2500, w: 300 },   // gap 2 — ★ IMPOSSIBLE to jump, crate + player stacking REQUIRED
    { x: 3200, w: 300 },   // gap 3 — jumpable from nearby elevated platform
];

// Respawn point per player
let spawnPoint = { x: 80, y: 200 };

/* ── Socket ──────────────────────────────────────────────────────────── */
const socket = io(SERVER_URL);
let myPlayerId  = null;
let gameStarted = false;

/* ── Loading screen ──────────────────────────────────────────────────── */
const statusDiv = document.createElement('div');
statusDiv.style.cssText = `
    position: fixed; top: 50%; left: 50%;
    transform: translate(-50%, -50%);
    font-family: sans-serif; font-size: 22px; color: #fff;
    background: rgba(0,0,0,0.75); padding: 24px 36px;
    border-radius: 10px; z-index: 100; text-align: center;
`;
statusDiv.textContent = 'Connexion au serveur…';
document.body.style.margin = '0';
document.body.style.background = '#111';
document.body.appendChild(statusDiv);

socket.on('connect',       () => { statusDiv.textContent = 'Connecté ! En attente d\'un deuxième joueur…'; });
socket.on('connect_error', () => { statusDiv.textContent = `Impossible de joindre le serveur (${SERVER_URL})`; });
socket.on('room_full',     () => { statusDiv.textContent = 'Partie pleine — réessayez plus tard.'; });

socket.on('player_assigned', ({ playerId }) => {
    myPlayerId = playerId;
    statusDiv.textContent = `Joueur ${playerId} – En attente du deuxième joueur…`;
});

socket.on('player_count', (count) => {
    if (count === 2 && !gameStarted) { gameStarted = true; startGame(); }
    if (count === 2) statusDiv.style.display = 'none';
    if (count < 2 && gameStarted) { statusDiv.style.display = ''; statusDiv.textContent = 'L\'autre joueur s\'est déconnecté…'; }
});

/* ── Dialogs ─────────────────────────────────────────────────────────── */
const DIALOGS = {
    collectCarteRhino : 'Vous avez trouvé la carte du Rhinocéros !',
    collectCarteZebre : 'Vous avez trouvé la carte du Zèbre !',
    collectBiscuit    : 'Vous avez trouvé un biscuit !',
    collectPate       : 'Vous avez trouvé de la pâte !',
    craftDone         : 'Vous avez récupéré tout les ingrédients nécessaires et fabriqué un paquet de biscuits !',
    rhinoNocard       : 'Le Rhinocéros cherche sa carte',

    rhinoGivecard     : 'Le Rhinocéros vous a donné les biscuits !',
    rhinoDone         : 'Le Rhinocéros a terminé sa tâche.',
    zebreNocard       : 'Le Zèbre cherche sa carte',
    zebreGivecard     : 'Le Zèbre vous a donné la pâte a tartiner !',
    zebreDone         : 'Le Zèbre a terminé sa tâche.',
    singeLocked       : 'Le Singe est enfermé.',
    singeHint         : 'Allez récupérer tous les ingrédients afin d\'aider le Singe !',
    singeOpen         : 'Le Singe est libre !',
    singeFree         : 'Le Singe est libre !',
};

/* ── Shared game state ───────────────────────────────────────────────── */
let sharedState = {
    rhinoCardInWorld : true,
    zebraCardInWorld : true,
    rhinoHelped      : false,
    biscuitInWorld   : false,
    zebraHelped      : false,
    pateInWorld      : false,
    monkeyFreed      : false,
};

/* ── Runtime refs ────────────────────────────────────────────────────── */
let localPlayer, remotePlayer, cursors;
let remotePos   = { x: 0, y: 0 };
let crates      = [];
let crateNetPos = [];

const CRATE_SIZE = 55;
const CRATE_SPAWNS = [
    [300,  GROUND_SURF_Y - 27],   // zone 1 — available for misc use
    [2130, GROUND_SURF_Y - 27],   // zebra area — for 2-crate stack (A)
    [2300, GROUND_SURF_Y - 27],   // zebra area — for 2-crate stack (B)
    //[2430, GROUND_SURF_Y - 27],   // near gap 2 edge — push to gap for stepping
];

/* ── Crate factories ─────────────────────────────────────────────────── */
function createDynamicCrate(scene, x, y) {
    const c = scene.add.image(x, y, 'caisse').setDisplaySize(CRATE_SIZE, CRATE_SIZE);
    scene.physics.add.existing(c);
    // Dynamic body: setSize is in source pixels (auto-scaled by _sx/_sy)
    // Full texture = full hitbox → matches displaySize exactly
    c.body.setBounce(0);
    c.body.setDragX(600);
    c.body.setMaxVelocity(250, 600);
    c.body.setMass(3);
    c.body.setCollideWorldBounds(true);
    return c;
}
function createStaticCrate(scene, x, y) {
    const c = scene.add.image(x, y, 'caisse').setDisplaySize(CRATE_SIZE, CRATE_SIZE);
    scene.physics.add.existing(c, true);
    // Static body: setSize uses world pixels directly (no scaling)
    c.body.setSize(CRATE_SIZE, CRATE_SIZE);
    return c;
}

/* ── startGame ───────────────────────────────────────────────────────── */
function startGame() {
    new Phaser.Game({
        type   : Phaser.AUTO,
        width  : window.innerWidth,
        height : window.innerHeight,
        scale  : { mode: Phaser.Scale.RESIZE, autoCenter: Phaser.Scale.CENTER_BOTH },
        render : { antialias: true, roundPixels: false, resolution: window.devicePixelRatio ?? 1 },
        physics: { default: 'arcade', arcade: { gravity: { y: 600 } } },
        scene  : { preload, create, update },
        backgroundColor: '#1a1a2e',
    });
}

/* ── preload ─────────────────────────────────────────────────────────── */
function preload() {
    this.load.image('background',       'background/background.png');
    this.load.image('ground-start',     'terrain/ground/bloc-1-départ.png');
    this.load.image('ground-mid',       'terrain/ground/bloc-3-milieu.png');
    this.load.image('ground-end',       'terrain/ground/bloc-2-fin.png');
    this.load.image('platform',         'terrain/volant/flying-platform.png');
    this.load.image('arbre',            'terrain/props/arbre normal.png');
    this.load.image('souche',           'terrain/ground/souche arbre mort.png');
    this.load.image('cage',             'terrain/props/cage du singe.png');
    this.load.image('npc-rhino',        'npc/Rhino.gif');
    this.load.image('npc-zebre',        'npc/zebre.gif');
    this.load.image('npc-singe',        'npc/Singe.gif');
    this.load.image('bulle',            'npc/bulle voix off.png');
    this.load.image('fleche',           'fleche suivant pour les bulles de textes.png');
    this.load.image('item-carte-rhino', 'items/carte rhinoceros.png');
    this.load.image('item-carte-zebre', 'items/carte zebre.png');
    this.load.image('item-carte-dos',   'items/carte dos.png');
    this.load.image('item-biscuit',     'items/Biscuitsimple.png');
    this.load.image('item-pate',        'items/pate a tartiner.png');
    this.load.image('item-paquet',      'items/Biscuitpaquet.png');
    this.load.image('caisse',           'items/caisse.png');
    this.load.image('water',            'terrain/ground/bloc eau.png');

    // Giraffe run frames (9)
    for (let i = 1; i <= 9; i++) this.load.image(`giraffe-${i}`, `sprites/giraffe/G${i}.png`);
    // Lion run frames (10)
    for (let i = 1; i <= 10; i++) this.load.image(`lion-${i}`, `sprites/lion/L${i}.png`);
}

/* ── Dialog system — speech bubble above NPC ──────────────────────────── */
let dlgObjs     = [];
let dlgCb       = null;
let dlgScene    = null;
let dlgActive   = false;
let dlgTimer    = null;
let cardOverlay = null;   // { bg, card, text, npcX, npcY, onClose } — stays until E
let invObjs     = [];
let myItems     = [];
let eKey;

const BULLE_W = 210;
const BULLE_H = Math.round(BULLE_W / R.bulle);
const BUBBLE_DURATION = 3000;

/**
 * Show speech bubble above world position (npcX, npcY).
 * text = single string, onClose = optional callback, cardKey = optional card flash.
 */
function startDialog(scene, text, npcX, npcY, onClose, cardKey, _remote) {
    if (dlgActive || cardOverlay) return;
    dlgScene  = scene;

    // Broadcast to other screen (only if local action)
    if (!_remote) socket.emit('show_dialog', { text, npcX, npcY, cardKey });

    if (cardKey) {
        // Item stays on screen until player presses E
        const sw = scene.scale.width, sh = scene.scale.height;
        const ratioMap = {
            'item-carte-rhino': R.carteItem, 'item-carte-zebre': R.carteItem,
            'item-biscuit': R.biscuit, 'item-pate': R.pate, 'item-paquet': R.paquet,
        };
        const ratio = ratioMap[cardKey] || R.carteItem;
        const cardH = Math.min(sh * 0.7, 520);
        const cardW = Math.round(cardH * ratio);
        const bg   = scene.add.rectangle(sw / 2, sh / 2, sw, sh, 0x000000, 0.7)
            .setScrollFactor(0).setDepth(DEPTH.CARD_BG);
        const card = scene.add.image(sw / 2, sh / 2, cardKey)
            .setScrollFactor(0).setDepth(DEPTH.CARD).setDisplaySize(cardW, cardH);
        const hint = scene.add.text(sw / 2, sh - 40, 'Appuie sur E', {
            fontSize: '16px', fill: '#fff', fontStyle: 'bold',
            stroke: '#000', strokeThickness: 3,
        }).setOrigin(0.5).setScrollFactor(0).setDepth(DEPTH.CARD);
        cardOverlay = { bg, card, hint, text, npcX, npcY, onClose: onClose || null };
    } else {
        dlgActive = true;
        dlgCb     = onClose || null;
        showBubble(scene, text, npcX, npcY);
    }
}

/** Dismiss the card overlay (called on E press) */
function dismissCard(_remote) {
    if (!cardOverlay) return;

    // Broadcast to other screen (only if local action)
    if (!_remote) socket.emit('dismiss_card');

    const { bg, card, hint, text, npcX, npcY, onClose } = cardOverlay;
    bg.destroy(); card.destroy(); hint.destroy();
    cardOverlay = null;
    // Now show the speech bubble
    dlgActive = true;
    dlgCb     = onClose || null;
    showBubble(dlgScene, text, npcX, npcY);
}

function showBubble(scene, text, wx, wy) {
    closeBubble();
    const bubbleY = wy - 100;
    const bulle = scene.add.image(wx, bubbleY, 'bulle')
        .setDisplaySize(BULLE_W, BULLE_H).setDepth(DEPTH.DLG_BG).setOrigin(0.5, 1);
    const txt = scene.add.text(wx, bubbleY - BULLE_H / 2, text, {
        fontSize: '13px', fill: '#000', fontStyle: 'bold',
        wordWrap: { width: BULLE_W - 36 }, align: 'center', lineSpacing: 3,
    }).setOrigin(0.5, 0.5).setDepth(DEPTH.DLG_TXT);
    dlgObjs = [bulle, txt];
    dlgTimer = scene.time.delayedCall(BUBBLE_DURATION, () => closeBubble());
}

function closeBubble() {
    dlgActive = false;
    dlgObjs.forEach(o => o.destroy());
    dlgObjs = [];
    if (dlgTimer) { dlgTimer.remove(false); dlgTimer = null; }
    if (dlgCb) { const cb = dlgCb; dlgCb = null; cb(); }
}

/* ── Inventory HUD ───────────────────────────────────────────────────── */
function addItem(key, _remote) {
    if (myItems.includes(key)) return;
    myItems.push(key);
    rebuildInvHUD(dlgScene);
    if (!_remote) { socket.emit('inventory_add', key); tryAutoCraft(); }
}
function removeItem(key, _remote) {
    const idx = myItems.indexOf(key);
    if (idx >= 0) myItems.splice(idx, 1);
    rebuildInvHUD(dlgScene);
    if (!_remote) socket.emit('inventory_remove', key);
}
function hasItem(key) { return myItems.includes(key); }

/** Compute correct display size for item sprites — max 40px on longest side */
function itemSize(key) {
    const ratioMap = {
        'item-carte-rhino': R.carteItem, 'item-carte-zebre': R.carteItem, 'item-carte-dos': R.carteItem,
        'item-biscuit': R.biscuit, 'item-pate': R.pate, 'item-paquet': R.paquet,
    };
    const r = ratioMap[key] || 1;
    const MAX = 40;
    return r >= 1 ? { w: MAX, h: Math.round(MAX / r) } : { w: Math.round(MAX * r), h: MAX };
}

function rebuildInvHUD(scene) {
    if (!scene) return;
    invObjs.forEach(o => o.destroy());
    invObjs = [];
    myItems.forEach((key, i) => {
        const { w, h } = itemSize(key);
        const icon = scene.add.image(36 + i * 48, 36, key)
            .setDisplaySize(w, h).setScrollFactor(0).setDepth(DEPTH.INV);
        invObjs.push(icon);
    });
}

function tryAutoCraft() {
    if (hasItem('item-biscuit') && hasItem('item-pate')) {
        removeItem('item-biscuit');
        removeItem('item-pate');
        addItem('item-paquet');
        if (dlgScene) startDialog(dlgScene, DIALOGS.craftDone, localPlayer.x, localPlayer.y - 30, null, 'item-paquet');
    }
}

/* ── create ──────────────────────────────────────────────────────────── */
function create() {
    const scene = this;
    myItems     = [];
    invObjs     = [];
    dlgActive   = false;
    dlgObjs     = [];
    dlgScene    = scene;

    /* -- Background fixé à l'écran -- */
    scene.add.image(window.innerWidth / 2, window.innerHeight / 2, 'background')
        .setDisplaySize(window.innerWidth, window.innerHeight)
        .setScrollFactor(0).setDepth(DEPTH.BG);

    /* -- Bounds -- */
    scene.physics.world.setBounds(0, 0, GAME_W, GAME_H);
    scene.cameras.main.setBounds(0, 0, GAME_W, GAME_H);

    /* -- Sol visuels (depth GROUND → renders OVER players) -- */
    /* Each ground segment between gaps gets start/end edge tiles for seamless look */
    const TILE_W = Math.round(TILE_H * R.tile);
    const groundY = GAME_H - TILE_H / 2;

    // Build ground segments between water gaps
    const sortedGapsVis = [...WATER_GAPS].sort((a, b) => a.x - b.x);
    const groundSegments = [];
    let gSegLeft = 0;
    for (const g of sortedGapsVis) {
        if (g.x > gSegLeft) groundSegments.push({ left: gSegLeft, right: g.x });
        gSegLeft = g.x + g.w;
    }
    if (gSegLeft < GAME_W) groundSegments.push({ left: gSegLeft, right: GAME_W });

    // Render each segment with start / mid / end tiles aligned to segment edges
    for (const seg of groundSegments) {
        const segW = seg.right - seg.left;
        const tileCount = Math.max(1, Math.ceil(segW / TILE_W));
        for (let i = 0; i < tileCount; i++) {
            let tx, texKey;
            if (tileCount === 1) {
                tx = seg.left + segW / 2;
                texKey = 'ground-mid';
            } else if (i === 0) {
                tx = seg.left + TILE_W / 2;          // left-align first tile
                texKey = 'ground-start';
            } else if (i === tileCount - 1) {
                tx = seg.right - TILE_W / 2;          // right-align last tile
                texKey = 'ground-end';
            } else {
                tx = seg.left + TILE_W / 2 + i * TILE_W;
                texKey = 'ground-mid';
            }
            scene.add.image(tx, groundY, texKey)
                .setDisplaySize(TILE_W, TILE_H).setDepth(DEPTH.GROUND);
        }
    }

    /* -- Ground colliders — separate segments between gaps -- */
    /* Each segment extends a small buffer (EDGE_BUF) into the gap so the player
       can run right up to the visual edge before falling.                        */
    const EDGE_BUF = 18;   // px of extra ground past visual gap edge
    const groundSegs = [];
    let segStart = 0;
    // Sort gaps by x
    const sortedGaps = [...WATER_GAPS].sort((a, b) => a.x - b.x);
    for (let gi = 0; gi < sortedGaps.length; gi++) {
        const g = sortedGaps[gi];
        if (g.x > segStart) {
            const sL = segStart;
            const sR = g.x + EDGE_BUF;          // extend into gap
            const segW = sR - sL;
            const seg = scene.add.rectangle(sL + segW / 2, GROUND_COL_Y, segW, 4, 0xff0000, 0);
            scene.physics.add.existing(seg, true);
            groundSegs.push(seg);
        }
        segStart = g.x + g.w - EDGE_BUF;        // next segment starts a bit inside gap
    }
    // Final segment after last gap
    if (segStart < GAME_W) {
        const segW = GAME_W - segStart;
        const seg = scene.add.rectangle(segStart + segW / 2, GROUND_COL_Y, segW, 4, 0xff0000, 0);
        scene.physics.add.existing(seg, true);
        groundSegs.push(seg);
    }

    /* -- Water visuals + kill zones -- */
    const waterKillZones = [];
    for (const g of WATER_GAPS) {
        // Water sprite filling the gap
        const waterH = Math.round(g.w / R.water) * 1.8; // Increased water height
        const waterW = g.w * 1.5; // Increased water width
        scene.add.image(g.x + g.w / 2, GAME_H - waterH / 2, 'water')
            .setDisplaySize(waterW, waterH).setDepth(DEPTH.DECO);
        // Kill zone — touching water respawns the player
        const killZone = scene.add.rectangle(g.x + g.w / 2, GAME_H - 20, g.w - 10, 40, 0x000000, 0);
        scene.physics.add.existing(killZone, true);
        waterKillZones.push(killZone);
    }

    /* -- Décors (trees = big, far background) -- */
    const TREE_H = 280;
    const TREE_W = Math.round(TREE_H * R.arbre);
    ;[150, 700, 1400, 1850, 2300, 3000, 3600].forEach(x =>
        scene.add.image(x, GROUND_SURF_Y - TREE_H / 2 + 10, 'arbre')
            .setDisplaySize(TREE_W, TREE_H).setDepth(DEPTH.TREE));

    const SOUCHE_W = 58, SOUCHE_H = Math.round(SOUCHE_W / R.souche);
    ;[500, 1000, 1650, 2400, 3100].forEach(x =>
        scene.add.image(x, GROUND_SURF_Y - SOUCHE_H / 2 + 4, 'souche')
            .setDisplaySize(SOUCHE_W, SOUCHE_H).setDepth(DEPTH.DECO));

    /* -- Cage du Singe (square, centered on singe, in front of NPC) -- */
    const cageImg = scene.add.image(POS.singe.x, POS.singe.y, 'cage')
        .setDisplaySize(110, 110).setDepth(DEPTH.NPC + 1);

    /* -- Plateformes -- */
    /*
     * Level design — COOPERATIVE REQUIREMENTS:
     *
     * Zone 1 (0-1050):  Rhino card on HIGH platform → ★ PLAYER STACKING (one on other)
     * Gap 1  (1050-1300): 250px — jumpable with running start
     * Zone 3 (1300-2500): Zebra card VERY HIGH → ★ 2-CRATE STACK (lion pushes both)
     * Gap 2  (2500-2900): 400px — ★ IMPOSSIBLE to jump, crate at edge + player stacking
     * Zone 5 (2900-3200): Landing, navigation
     * Gap 3  (3200-3500): 300px — jumpable from elevated platform nearby
     * Zone 7 (3500-3840): Singe cage, final area
     *
     * The game CANNOT be completed solo:
     *  - Only the lion (P2) can push crates
     *  - Rhino card requires jumping from partner's head
     *  - Zebra card requires 2 stacked crates
     *  - Gap 2 requires a crate at the edge + player stacking to reach stepping stone
     */
    const COLLIDER_H = 16;
    const PLATFORM_DEFS = [
        // ── Zone 1 — Rhino card (★ PLAYER STACKING) ──
        // Too high for solo or crate → one player MUST stand on the other
        [  420, GAME_H - 322, 140],   // ★ Rhino card here — needs player stacking

        // Navigation before gap 1
        //[  800, GAME_H - 170, 130],   // optional shortcut

        // ── Zone 3 — Zebra area (1300-2500) ──
        [ 1450, GAME_H - 170, 160],   // low step after gap 1
        [ 1700, GAME_H - 250, 130],   // higher step
        [ 1950, GAME_H - 170, 150],   // near zebra NPC
        // Two crates must be stacked below by the lion
        [ 2150, GAME_H - 362, 120],   // ★ Zebra card here — needs 2-crate stack

        // ── Zone 4 — Gap 2 crossing (2500-2900 ★ COOP REQUIRED) ──
        // Lion pushes crate to gap edge, jumps on giraffe → stepping stone → across
        // Giraffe jumps on crate → stepping stone → across
        [ 2700, GAME_H - 260, 100],   // ★ Stepping stone — colY≈464, needs crate boost from edge

        // ── Zone 5 — After gap 2 (2900-3200) ──
        [ 3050, GAME_H - 190, 160],   // landing platform

        // ── Zone 6 — Gap 3 (3200-3500) ──
        // Jumpable from the elevated platform at 3050 with running start
        [ 3350, GAME_H - 200,  90],   // optional safety stepping stone

        // ── Zone 7 — Singe area (3500+) ──
        //[ 3600, GAME_H - 160, 140],   // near singe cage
    ];
    const platforms = PLATFORM_DEFS.map(([cx, cy, w]) => {
        const ph = Math.round(w / R.platform);           // native ratio height
        scene.add.image(cx, cy, 'platform').setDisplaySize(w, ph).setDepth(DEPTH.PLAT);
        // Collider sits a bit lower than centre — ~45% from top of image
        const PLAT_TOP = Math.round(ph * 0.45);
        const colY = cy - ph / 2 + PLAT_TOP + COLLIDER_H / 2;
        const col  = scene.add.rectangle(cx, colY, w * 0.80, COLLIDER_H, 0x00ff00, 0);
        scene.physics.add.existing(col, true);
        return col;
    });

    /* -- NPCs (proper aspect ratios) -- */
    scene.add.image(POS.rhino.x, POS.rhino.y, 'npc-rhino')
        .setDisplaySize(Math.round(NPC_H.rhino * R.rhino), NPC_H.rhino).setDepth(DEPTH.NPC);
    scene.add.image(POS.zebre.x, POS.zebre.y, 'npc-zebre')
        .setDisplaySize(Math.round(NPC_H.zebre * R.zebre), NPC_H.zebre).setDepth(DEPTH.NPC);
    const singeImg = scene.add.image(POS.singe.x, POS.singe.y, 'npc-singe')
        .setDisplaySize(Math.round(NPC_H.singe * R.singe), NPC_H.singe).setDepth(DEPTH.NPC);

    /* -- Items monde -- */
    const worldItems = {};

    function spawnWorldItem(key, x, y) {
        if (worldItems[key]) return;
        const { w, h } = itemSize(key);
        const spr = scene.add.image(x, y, key).setDisplaySize(w, h).setDepth(DEPTH.ITEM);
        scene.physics.add.existing(spr, true);
        scene.tweens.add({ targets: spr, y: y - 8, duration: 900, yoyo: true, repeat: -1, ease: 'Sine.easeInOut' });
        worldItems[key] = spr;
    }
    function destroyWorldItem(key) {
        if (!worldItems[key]) return;
        worldItems[key].destroy();
        delete worldItems[key];
    }

    if (sharedState.rhinoCardInWorld) spawnWorldItem('item-carte-rhino', POS.carteRhino.x, POS.carteRhino.y);
    if (sharedState.zebraCardInWorld) spawnWorldItem('item-carte-zebre', POS.carteZebre.x, POS.carteZebre.y);
    if (sharedState.biscuitInWorld)   spawnWorldItem('item-biscuit',     POS.biscuit.x, POS.biscuit.y);
    if (sharedState.pateInWorld)      spawnWorldItem('item-pate',        POS.pate.x, POS.pate.y);

    /* -- Joueurs -- */
    // Player 1 = Giraffe (red), Player 2 = Lion (blue)
    // All frames normalized to uniform canvas: giraffe 1182×1505, lion 1107×1392
    // Single scale factor → no stretch, consistent size across frames
    const PLAYER_CFG = {
        giraffe: {
            frameW: 1182, frameH: 1505,
            scale: 95 / 1505,
            // body centered horizontally (auto), full height for proper ground contact
            body: { w: 500, h: 1400 },
        },
        lion: {
            frameW: 1107, frameH: 1392,
            scale: 70 / 1392,
            body: { w: 500, h: 1300 },
        },
    };

    const localType  = myPlayerId === 1 ? 'giraffe' : 'lion';
    const remoteType = myPlayerId === 1 ? 'lion'    : 'giraffe';
    const localFirstFrame  = localType  === 'giraffe' ? 'giraffe-1' : 'lion-1';
    const remoteFirstFrame = remoteType === 'giraffe' ? 'giraffe-1' : 'lion-1';

    // Create animations
    scene.anims.create({
        key: 'giraffe-run',
        frames: Array.from({ length: 9 }, (_, i) => ({ key: `giraffe-${i + 1}` })),
        frameRate: 12,
        repeat: -1,
    });
    scene.anims.create({
        key: 'lion-run',
        frames: Array.from({ length: 10 }, (_, i) => ({ key: `lion-${i + 1}` })),
        frameRate: 14,
        repeat: -1,
    });

    const lCfg = PLAYER_CFG[localType];

    localPlayer = scene.add.sprite(myPlayerId === 1 ? 80 : 130, 200, localFirstFrame)
        .setScale(lCfg.scale).setDepth(DEPTH.PLAYER);
    scene.physics.add.existing(localPlayer);
    // setSize with center=true (default) auto-centers the body in the frame
    localPlayer.body.setSize(lCfg.body.w, lCfg.body.h);
    localPlayer.body.setCollideWorldBounds(true);
    localPlayer._animKey = `${localType}-run`;
    spawnPoint = { x: localPlayer.x, y: 200 };

    const rCfg = PLAYER_CFG[remoteType];

    remotePlayer = scene.add.sprite(myPlayerId === 1 ? 130 : 80, 200, remoteFirstFrame)
        .setScale(rCfg.scale).setDepth(DEPTH.PLAYER);
    scene.physics.add.existing(remotePlayer, true);
    remotePlayer._animKey = `${remoteType}-run`;
    remotePlayer._prevX = remotePlayer.x;
    remotePos = { x: remotePlayer.x, y: remotePlayer.y };

    /* -- Crates -- */
    const isBlue = myPlayerId === 2;
    if (isBlue) {
        crates = CRATE_SPAWNS.map(([x, y]) => createDynamicCrate(scene, x, y));
        crates.forEach(c => {
            groundSegs.forEach(seg => scene.physics.add.collider(c, seg));
            platforms.forEach(p => scene.physics.add.collider(c, p));
        });
        for (let i = 0; i < crates.length; i++)
            for (let j = i + 1; j < crates.length; j++)
                scene.physics.add.collider(crates[i], crates[j]);
        crates.forEach(c => scene.physics.add.collider(localPlayer, c));
        crates.forEach(c => scene.physics.add.collider(c, remotePlayer));
    } else {
        crates = CRATE_SPAWNS.map(([x, y]) => createStaticCrate(scene, x, y));
        crates.forEach(c => scene.physics.add.collider(localPlayer, c));
        crateNetPos = [];
        socket.off('remote_crates_update');
        socket.on('remote_crates_update', (pos) => { crateNetPos = pos; });
        socket.emit('request_crates');
    }

    /* -- Collisions joueur local -- */
    groundSegs.forEach(seg => scene.physics.add.collider(localPlayer, seg));
    platforms.forEach(p => scene.physics.add.collider(localPlayer, p));
    scene.physics.add.collider(localPlayer, remotePlayer);

    /* -- Water kill zone overlap -- */
    waterKillZones.forEach(kz => {
        scene.physics.add.overlap(localPlayer, kz, () => {
            // Respawn at spawn point
            localPlayer.body.reset(spawnPoint.x, spawnPoint.y);
            localPlayer.body.setVelocity(0, 0);
        });
    });

    /* -- Caméra -- */
    scene.cameras.main.setZoom(1.4);
    scene.cameras.main.startFollow(localPlayer, true, 0.1, 0.1);

    /* -- Clavier -- */
    cursors = scene.input.keyboard.createCursorKeys();
    eKey    = scene.input.keyboard.addKey(Phaser.Input.Keyboard.KeyCodes.E);

    /* -- Label "E" au-dessus des zones interactives -- */
    function labelE(x, y) {
        return scene.add.text(x, y - 70, '[E]', { fontSize: '14px', fill: '#ffe066', stroke: '#000', strokeThickness: 3 })
            .setOrigin(0.5).setDepth(DEPTH.LABEL);
    }
    const rhinoLabel = labelE(POS.rhino.x, POS.rhino.y);
    const zebreLabel = labelE(POS.zebre.x, POS.zebre.y);
    const singeLabel = labelE(POS.singe.x, POS.singe.y);
    rhinoLabel.setVisible(false);
    zebreLabel.setVisible(false);
    singeLabel.setVisible(false);

    /* -- Interaction helper -- */
    function near(a, bx, by, dist = 90) {
        return Phaser.Math.Distance.Between(a.x, a.y, bx, by) < dist;
    }

    function tryInteract() {
        if (cardOverlay) { dismissCard(); return; }
        if (dlgActive) { closeBubble(); return; }

        // ── Pickup items du monde ──────────────────────────────────────
        for (const [key, spr] of Object.entries(worldItems)) {
            if (!spr.active) continue;
            if (near(localPlayer, spr.x, spr.y, 60)) {
                const isCard = key === 'item-carte-rhino' || key === 'item-carte-zebre';
                const dlgKey = isCard
                    ? (key === 'item-carte-rhino' ? 'collectCarteRhino' : 'collectCarteZebre')
                    : (key === 'item-biscuit' ? 'collectBiscuit' : 'collectPate');
                destroyWorldItem(key);
                if (key === 'item-carte-rhino') socket.emit('game_event', { type: 'collect_rhino_card' });
                if (key === 'item-carte-zebre') socket.emit('game_event', { type: 'collect_zebra_card' });
                if (key === 'item-biscuit')     socket.emit('game_event', { type: 'collect_biscuit' });
                if (key === 'item-pate')        socket.emit('game_event', { type: 'collect_pate' });
                addItem(key);
                startDialog(scene, DIALOGS[dlgKey], localPlayer.x, localPlayer.y - 20, null, key);
                return;
            }
        }

        // ── Rhino NPC ──────────────────────────────────────────────────
        if (near(localPlayer, POS.rhino.x, POS.rhino.y)) {
            if (sharedState.rhinoHelped) {
                startDialog(scene, DIALOGS.rhinoDone, POS.rhino.x, POS.rhino.y);
            } else if (hasItem('item-carte-rhino')) {
                removeItem('item-carte-rhino');
                socket.emit('game_event', { type: 'rhino_helped' });
                startDialog(scene, DIALOGS.rhinoGivecard, POS.rhino.x, POS.rhino.y, () => {
                    spawnWorldItem('item-biscuit', POS.biscuit.x, POS.biscuit.y);
                });
            } else {
                startDialog(scene, DIALOGS.rhinoNocard, POS.rhino.x, POS.rhino.y);
            }
            return;
        }

        // ── Zèbre NPC ──────────────────────────────────────────────────
        if (near(localPlayer, POS.zebre.x, POS.zebre.y)) {
            if (sharedState.zebraHelped) {
                startDialog(scene, DIALOGS.zebreDone, POS.zebre.x, POS.zebre.y);
            } else if (hasItem('item-carte-zebre')) {
                removeItem('item-carte-zebre');
                socket.emit('game_event', { type: 'zebre_helped' });
                startDialog(scene, DIALOGS.zebreGivecard, POS.zebre.x, POS.zebre.y, () => {
                    spawnWorldItem('item-pate', POS.pate.x, POS.pate.y);
                });
            } else {
                startDialog(scene, DIALOGS.zebreNocard, POS.zebre.x, POS.zebre.y);
            }
            return;
        }

        // ── Singe NPC ──────────────────────────────────────────────────
        if (near(localPlayer, POS.singe.x, POS.singe.y)) {
            if (sharedState.monkeyFreed) {
                startDialog(scene, DIALOGS.singeFree, POS.singe.x, POS.singe.y);
            } else if (hasItem('item-paquet')) {
                removeItem('item-paquet');
                socket.emit('game_event', { type: 'monkey_freed' });
                startDialog(scene, DIALOGS.singeOpen, POS.singe.x, POS.singe.y, () => {
                    scene.tweens.add({ targets: cageImg, y: cageImg.y + 20, alpha: 0, duration: 1200 });
                    socket.emit('show_win');
                    showWin(scene);
                });
            } else if (hasItem('item-biscuit') || hasItem('item-pate')) {
                startDialog(scene, DIALOGS.singeHint, POS.singe.x, POS.singe.y);
            } else {
                startDialog(scene, DIALOGS.singeLocked, POS.singe.x, POS.singe.y);
            }
            return;
        }
    }

    /* -- Win screen -- */
    function showWin(sc) {
        sc.time.delayedCall(1800, () => {
            const sw = sc.scale.width, sh = sc.scale.height;
            sc.add.rectangle(sw / 2, sh / 2, sw, sh, 0x000000, 0.8)
                .setScrollFactor(0).setDepth(DEPTH.WIN_BG);
            sc.add.text(sw / 2, sh / 2, 'singe est libéré gg', {
                fontSize: '32px', fill: '#ffe066', align: 'center',
                stroke: '#000', strokeThickness: 4,
            }).setOrigin(0.5).setScrollFactor(0).setDepth(DEPTH.WIN_TXT);
        });
    }

    /* -- Inventaire partagé (sync réseau) -- */
    socket.off('remote_inventory_add');
    socket.on('remote_inventory_add', (key) => addItem(key, true));
    socket.off('remote_inventory_remove');
    socket.on('remote_inventory_remove', (key) => removeItem(key, true));
    socket.off('remote_inventory_sync');
    socket.on('remote_inventory_sync', (items) => { myItems = [...items]; rebuildInvHUD(scene); });
    socket.emit('request_inventory');

    /* -- Dialogues / cartes / victoire partagés -- */
    socket.off('remote_show_dialog');
    socket.on('remote_show_dialog', ({ text, npcX, npcY, cardKey }) => {
        startDialog(scene, text, npcX, npcY, null, cardKey, true);
    });
    socket.off('remote_dismiss_card');
    socket.on('remote_dismiss_card', () => dismissCard(true));
    socket.off('remote_show_win');
    socket.on('remote_show_win', () => showWin(scene));

    /* -- Server game state sync -- */
    socket.off('game_state_update');
    socket.on('game_state_update', (state) => {
        sharedState = state;
        if (state.biscuitInWorld && !worldItems['item-biscuit'])
            spawnWorldItem('item-biscuit', POS.biscuit.x, POS.biscuit.y);
        if (!state.biscuitInWorld)
            destroyWorldItem('item-biscuit');
        if (state.pateInWorld && !worldItems['item-pate'])
            spawnWorldItem('item-pate', POS.pate.x, POS.pate.y);
        if (!state.pateInWorld)
            destroyWorldItem('item-pate');
        if (!state.rhinoCardInWorld)  destroyWorldItem('item-carte-rhino');
        if (!state.zebraCardInWorld)  destroyWorldItem('item-carte-zebre');
        if (state.monkeyFreed) {
            scene.tweens.add({ targets: cageImg, y: cageImg.y + 20, alpha: 0, duration: 1200 });
        }
    });
    socket.emit('request_game_state');

    /* -- Remote player -- */
    socket.off('remote_player_update');
    socket.on('remote_player_update', ({ x, y }) => { remotePos = { x, y }; });

    /* -- E-key / click to dismiss bubble -- */
    scene.input.on('pointerdown', () => { if (dlgActive) closeBubble(); });

    /* -- Label visibility per frame (stored for update) -- */
    scene._rhinoLabel = rhinoLabel;
    scene._zebreLabel = zebreLabel;
    scene._singeLabel = singeLabel;
    scene._near       = near;
    scene._tryInteract = tryInteract;
}

/* ── update ──────────────────────────────────────────────────────────── */
function update() {
    if (!localPlayer) return;

    // Mouvement
    const moving = cursors.left.isDown || cursors.right.isDown;
    if (cursors.left.isDown) {
        localPlayer.body.setVelocityX(-210);
        localPlayer.setFlipX(true);
    } else if (cursors.right.isDown) {
        localPlayer.body.setVelocityX(210);
        localPlayer.setFlipX(false);
    } else {
        localPlayer.body.setVelocityX(0);
    }
    if (cursors.up.isDown && localPlayer.body.touching.down) {
        localPlayer.body.setVelocityY(-420);
    }

    // Animation locale
    if (moving) {
        if (!localPlayer.anims.isPlaying || localPlayer.anims.currentAnim?.key !== localPlayer._animKey)
            localPlayer.play(localPlayer._animKey);
    } else {
        localPlayer.stop();
        // Reset to first frame (idle)
        localPlayer.setTexture(localPlayer._animKey === 'giraffe-run' ? 'giraffe-1' : 'lion-1');
    }

    // Touche E
    if (Phaser.Input.Keyboard.JustDown(eKey)) {
        this._tryInteract();
    }

    // Labels NPC
    this._rhinoLabel.setVisible(this._near(localPlayer, POS.rhino.x, POS.rhino.y));
    this._zebreLabel.setVisible(this._near(localPlayer, POS.zebre.x, POS.zebre.y));
    this._singeLabel.setVisible(this._near(localPlayer, POS.singe.x, POS.singe.y));

    // Sync réseau
    socket.emit('player_update', { x: localPlayer.x, y: localPlayer.y });

    const rx = Phaser.Math.Linear(remotePlayer.x, remotePos.x, 0.4);
    const ry = Phaser.Math.Linear(remotePlayer.y, remotePos.y, 0.4);
    remotePlayer.body.reset(rx, ry);

    // Remote player animation
    const rDx = rx - (remotePlayer._prevX || rx);
    if (Math.abs(rDx) > 0.5) {
        remotePlayer.setFlipX(rDx < 0);
        if (!remotePlayer.anims.isPlaying || remotePlayer.anims.currentAnim?.key !== remotePlayer._animKey)
            remotePlayer.play(remotePlayer._animKey);
    } else {
        remotePlayer.stop();
        remotePlayer.setTexture(remotePlayer._animKey === 'giraffe-run' ? 'giraffe-1' : 'lion-1');
    }
    remotePlayer._prevX = rx;

    if (myPlayerId === 2) {
        socket.emit('crates_update', crates.map(c => ({ x: c.x, y: c.y })));
    } else {
        crateNetPos.forEach((pos, i) => {
            if (!crates[i]) return;
            crates[i].body.reset(pos.x, pos.y);
        });
    }
}

