const express = require('express');
const http    = require('http');
const path    = require('path');
const { Server } = require('socket.io');
const cors    = require('cors');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, { cors: { origin: '*', methods: ['GET', 'POST'] } });

const PORT = 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'client', 'dist')));

/* ── State ────────────────────────────────────────────────── */
let scores         = [];
let takenIds       = new Set();
let cratePositions = null;   // dernières positions connues (autorité = joueur 2 / bleu)
let sharedInventory = [];    // inventaire global partagé

let sharedGameState = {
    rhinoCardInWorld : true,
    zebraCardInWorld : true,
    rhinoHelped      : false,
    biscuitInWorld   : false,
    zebraHelped      : false,
    pateInWorld      : false,
    monkeyFreed      : false,
};

function resetGameState() {
    sharedGameState = {
        rhinoCardInWorld : true,
        zebraCardInWorld : true,
        rhinoHelped      : false,
        biscuitInWorld   : false,
        zebraHelped      : false,
        pateInWorld      : false,
        monkeyFreed      : false,
    };
}

function getAvailableId() {
    if (!takenIds.has(1)) return 1;
    if (!takenIds.has(2)) return 2;
    return null;
}

/* ── API Scores ───────────────────────────────────────────── */
app.post('/api/scores', (req, res) => {
    const { pseudo, points } = req.body;
    scores.push({ pseudo, points, id: Date.now() });
    res.status(201).send({ message: 'Score enregistré !' });
});
app.get('/api/scores', (_req, res) => res.json(scores));

/* ── Socket.io ────────────────────────────────────────────── */
io.on('connection', (socket) => {
    const playerId = getAvailableId();
    if (playerId === null) {
        socket.emit('room_full');
        socket.disconnect(true);
        return;
    }

    takenIds.add(playerId);
    console.log(`Joueur ${playerId} connecté — ${socket.id}`);
    socket.emit('player_assigned', { playerId });
    io.emit('player_count', takenIds.size);

    /* Joueur : position */
    socket.on('player_update', (data) => {
        socket.broadcast.emit('remote_player_update', { playerId, x: data.x, y: data.y });
    });

    /* Crates : seul le joueur 2 (bleu) peut envoyer les positions */
    socket.on('crates_update', (positions) => {
        if (playerId !== 2) return;          // sécurité
        cratePositions = positions;
        socket.broadcast.emit('remote_crates_update', positions);
    });

    /* Un client demande l'état actuel des crates (reconnexion / démarrage) */
    socket.on('request_crates', () => {
        if (cratePositions) socket.emit('remote_crates_update', cratePositions);
    });

    /* Inventaire global partagé */
    socket.on('inventory_add', (key) => {
        if (!sharedInventory.includes(key)) sharedInventory.push(key);
        socket.broadcast.emit('remote_inventory_add', key);
    });
    socket.on('inventory_remove', (key) => {
        const idx = sharedInventory.indexOf(key);
        if (idx >= 0) sharedInventory.splice(idx, 1);
        socket.broadcast.emit('remote_inventory_remove', key);
    });
    socket.on('request_inventory', () => {
        if (sharedInventory.length > 0) socket.emit('remote_inventory_sync', sharedInventory);
    });

    /* Broadcast dialogues / cartes / victoire */
    socket.on('show_dialog', (data) => {
        socket.broadcast.emit('remote_show_dialog', data);
    });
    socket.on('dismiss_card', () => {
        socket.broadcast.emit('remote_dismiss_card');
    });
    socket.on('show_win', () => {
        socket.broadcast.emit('remote_show_win');
    });

    /* Événements narratifs partagés */
    socket.on('game_event', (event) => {
        switch (event.type) {
            case 'collect_rhino_card': sharedGameState.rhinoCardInWorld = false; break;
            case 'collect_zebra_card': sharedGameState.zebraCardInWorld = false; break;
            case 'rhino_helped'      : sharedGameState.rhinoHelped = true; sharedGameState.biscuitInWorld = true; break;
            case 'zebre_helped'      : sharedGameState.zebraHelped = true; sharedGameState.pateInWorld   = true; break;
            case 'collect_biscuit'   : sharedGameState.biscuitInWorld = false; break;
            case 'collect_pate'      : sharedGameState.pateInWorld   = false; break;
            case 'monkey_freed'      : sharedGameState.monkeyFreed   = true; break;
        }
        socket.broadcast.emit('game_state_update', sharedGameState);
    });

    /* Un client demande l'état courant du jeu (arrivée tardive) */
    socket.on('request_game_state', () => {
        socket.emit('game_state_update', sharedGameState);
    });

    /* Déconnexion */
    socket.on('disconnect', () => {
        console.log(`Joueur ${playerId} déconnecté`);
        takenIds.delete(playerId);
        if (takenIds.size === 0) { cratePositions = null; sharedInventory = []; resetGameState(); }
        io.emit('player_disconnected', { playerId });
        io.emit('player_count', takenIds.size);
    });
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`\nServeur démarré sur le port ${PORT}`);
    console.log(`Local :  http://localhost:${PORT}`);
    const { networkInterfaces } = require('os');
    const nets = networkInterfaces();
    for (const name of Object.keys(nets)) {
        for (const net of nets[name]) {
            if (net.family === 'IPv4' && !net.internal) {
                console.log(`Réseau : http://${net.address}:${PORT}`);
            }
        }
    }
    console.log('');
});