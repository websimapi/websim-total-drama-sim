const { useState, useEffect, useMemo, useSyncExternalStore } = React;

const room = new WebsimSocket();

const App = () => {
    const [showWinnerGallery, setShowWinnerGallery] = useState(false);
    const [initialized, setInitialized] = useState(false);
    
    // Subscribe to room state and presence
    const roomState = useSyncExternalStore(cb => room.subscribeRoomState(cb), () => room.roomState);
    const presence = useSyncExternalStore(cb => room.subscribePresence(cb), () => room.presence);
    const peers = useSyncExternalStore(cb => room.subscribePresence(cb), () => room.peers);

    const { gameState, players, timer, host, extendedTime, leaderId } = roomState || {};
    const me = players?.[room.clientId];
    const isLeader = room.clientId === leaderId;

    // Initialize room and player state
    useEffect(() => {
        const init = async () => {
            await room.initialize();
            const initialRoomState = room.roomState;
            const { username, avatarUrl } = await window.websim.getCurrentUser();

            let myStatus = 'contestant';
            if (initialRoomState.gameState && initialRoomState.gameState !== 'LOBBY') {
                myStatus = 'spectator';
            }

            const playerPayload = { [room.clientId]: { username, avatarUrl, status: myStatus } };

            if (!initialRoomState.players?.[room.clientId]) {
                 room.updateRoomState({
                    players: { ...initialRoomState.players, ...playerPayload },
                });
            }

            setInitialized(true);
        };
        init();
    }, []);

    // Leader-only logic for managing game flow
    useEffect(() => {
        if (!isLeader || !initialized) return;

        // --- Leader Election ---
        const contestantIds = Object.keys(players || {}).filter(id => players[id].status === 'contestant');
        const sortedContestants = contestantIds.sort();
        const newLeaderId = sortedContestants[0];

        if(newLeaderId && newLeaderId !== leaderId) {
            room.updateRoomState({ leaderId: newLeaderId });
        }


        // --- Lobby to Starting Transition ---
        if (gameState === 'LOBBY' && sortedContestants.length >= 3) {
            room.updateRoomState({ gameState: 'STARTING', timer: 20, extendedTime: {} });
            generateHostDialogue('STARTING', { playerCount: sortedContestants.length });
        }

        // --- Handle Disconnects ---
        const activePlayerIdsInState = Object.keys(players || {}).filter(id => ['contestant', 'spectator'].includes(players[id].status));
        for (const playerId of activePlayerIdsInState) {
            if (!peers[playerId] && players[playerId].status === 'contestant') {
                 const updatedPlayers = { ...players };
                 updatedPlayers[playerId].status = 'eliminated';
                 room.updateRoomState({ players: updatedPlayers });
                 generateHostDialogue('DISCONNECT', { username: players[playerId].username });
            }
        }
        
        // --- Game Over Check ---
        if (gameState === 'IN_GAME' && sortedContestants.length <= 1) {
            const winner = sortedContestants.length === 1 ? players[sortedContestants[0]] : null;
            room.updateRoomState({ gameState: 'GAME_OVER' });
            if (winner) {
                room.collection('winners_v1').create({ username: winner.username, date: new Date().toISOString() });
                generateHostDialogue('GAME_OVER', { winner: winner.username });
            } else {
                generateHostDialogue('GAME_OVER_NO_WINNER');
            }
            
            // Reset game after a delay
            setTimeout(() => {
                room.updateRoomState({
                    gameState: 'LOBBY',
                    players: {},
                    host: { dialogue: 'A new game is about to begin! Who will be the next champion?' },
                    timer: null,
                    extendedTime: {},
                    leaderId: null,
                });
            }, 15000);
        }

    }, [players, gameState, isLeader, initialized, peers]);
    
    // Leader-only timer logic
    useEffect(() => {
        if (!isLeader || gameState !== 'STARTING') return;

        if (timer <= 0) {
            room.updateRoomState({ gameState: 'IN_GAME' });
            generateHostDialogue('IN_GAME');
            return;
        }

        const interval = setInterval(() => {
            room.updateRoomState({ timer: room.roomState.timer - 1 });
        }, 1000);

        return () => clearInterval(interval);
    }, [isLeader, gameState, timer]);

    // Event handler for adding time
    useEffect(() => {
        const handleMessage = (event) => {
            if (isLeader && event.data.type === 'ADD_TIME') {
                const { fromClientId } = event.data;
                const currentRoomState = room.roomState;
                if (!currentRoomState.extendedTime[fromClientId]) {
                    room.updateRoomState({
                        timer: currentRoomState.timer + 10,
                        extendedTime: { ...currentRoomState.extendedTime, [fromClientId]: true }
                    });
                }
            }
        };
        room.onmessage = handleMessage;
        return () => { room.onmessage = null; };
    }, [isLeader]);
    
    const generateHostDialogue = async (context, data = {}) => {
        let prompt = "You are a sarcastic, slightly unhinged reality TV show host named 'Chris'. Your commentary is always witty and dramatic. Keep responses to 2-3 sentences.";
        
        switch(context) {
            case 'STARTING':
                prompt += ` The game is about to start with ${data.playerCount} contestants. Announce the 20-second countdown and tell them they can add time.`;
                break;
            case 'IN_GAME':
                prompt += " The game has begun! The only challenge for now is to stay connected. Announce that the last one standing wins. Make it sound more dramatic than it is.";
                break;
            case 'DISCONNECT':
                prompt += ` A contestant named ${data.username} has been eliminated because they disconnected. Make a sarcastic comment about their departure.`;
                break;
            case 'GAME_OVER':
                prompt += ` The game is over! Announce that ${data.winner} is the winner and has won the grand prize! Congratulate them with over-the-top praise.`;
                break;
            case 'GAME_OVER_NO_WINNER':
                 prompt += ` The game is over, but everyone was eliminated! Make a funny comment about how nobody won.`;
                break;
        }

        try {
            const completion = await websim.chat.completions.create({
                messages: [{ role: 'system', content: prompt }],
            });
            room.updateRoomState({ host: { dialogue: completion.content, avatarUrl: 'host_avatar.png' }});
        } catch (error) {
            console.error("LLM Error:", error);
            room.updateRoomState({ host: { dialogue: "My producer is telling me we have... technical difficulties. Stand by.", avatarUrl: 'host_avatar.png' }});
        }
    };
    
    if (!initialized || !me) {
        return <div className="loading">Entering the island...</div>;
    }
    
    const sortedPlayers = useMemo(() => Object.values(players || {}).sort((a,b) => a.username.localeCompare(b.username)), [players]);

    const renderGameContent = () => {
        if (me.status === 'spectator' && gameState !== 'LOBBY' && gameState !== 'GAME_OVER') {
            return <div className="lobby-view"><h2>You are a Spectator</h2><p>The current game is in progress. You can watch from the sidelines until it's over.</p></div>;
        }

        switch (gameState) {
            case 'STARTING':
                return <LobbyView timer={timer} extendedTime={extendedTime} />;
            case 'IN_GAME':
                return <GameView />;
            case 'GAME_OVER':
                return <GameOverView players={players}/>;
            case 'LOBBY':
            default:
                const contestantCount = sortedPlayers.filter(p => p.status === 'contestant').length;
                return (
                    <div className="lobby-view">
                        <h2>Waiting for Players...</h2>
                        <p>Welcome to Total Drama SIM! We need at least 3 contestants to start the game.</p>
                        <h3>{contestantCount} / 3 Contestants Ready</h3>
                    </div>
                );
        }
    };

    return (
        <div className="app-container">
            {showWinnerGallery && <WinnerGallery onClose={() => setShowWinnerGallery(false)} />}
            <header>
                <img src="logo.png" alt="Total Drama SIM Logo" className="logo" />
                <button className="winner-gallery-toggle" onClick={() => setShowWinnerGallery(true)}>🏆 Winner's Gallery</button>
            </header>
            <div className="main-content">
                <div className="game-area">
                    <HostDialogue host={host} />
                    {renderGameContent()}
                </div>
                <Sidebar players={sortedPlayers} />
            </div>
        </div>
    );
};

const HostDialogue = ({ host }) => {
    if (!host || !host.dialogue) return null;
    return (
        <div className="host-dialogue">
            <img src={host.avatarUrl} alt="Host" className="host-avatar" />
            <div className="dialogue-box">
                <h4 className="host-name">Chris</h4>
                <p className="dialogue-text">{host.dialogue}</p>
            </div>
        </div>
    );
};

const LobbyView = ({ timer, extendedTime }) => {
    const hasExtended = extendedTime?.[room.clientId];
    const handleAddTime = () => {
        room.send({ type: 'ADD_TIME' });
    };
    return (
        <div className="lobby-view">
            <h2>Game Starting!</h2>
            <div className="timer">{timer}</div>
            <p>The round will begin shortly! Each player can add 10 seconds to the clock once.</p>
            <button className="add-time-btn" onClick={handleAddTime} disabled={hasExtended}>
                {hasExtended ? 'Time Extended!' : '+10 Seconds'}
            </button>
        </div>
    );
};

const GameView = () => {
    return (
        <div className="lobby-view">
            <h2>The Challenge is ON!</h2>
            <img src="campfire.png" alt="Campfire" className="campfire-img" />
            <p>Stay connected! The last contestant remaining on the island will be crowned the winner!</p>
        </div>
    );
}

const GameOverView = ({ players }) => {
    const winner = Object.values(players || {}).find(p => p.status === 'contestant');
    return (
        <div className="game-over-view">
            <h2>Game Over!</h2>
            {winner ? (
                <>
                    <h3>Congratulations, {winner.username}!</h3>
                    <p>You are the last one standing and the winner of Total Drama SIM!</p>
                </>
            ) : (
                <h3>No Winner!</h3>
            )}
            <p>A new game will begin shortly...</p>
        </div>
    )
}

const Sidebar = ({ players }) => (
    <aside className="sidebar">
        <h3>Contestants</h3>
        <div className="player-list">
            {players.map(player => <PlayerCard key={player.username} player={player} />)}
        </div>
    </aside>
);

const PlayerCard = ({ player }) => {
    const getStatusClass = (status) => {
        if (status === 'eliminated') return 'eliminated';
        if (status === 'spectator') return 'spectator';
        return '';
    }
    return (
        <div className={`player-card ${getStatusClass(player.status)}`}>
            <img src={player.avatarUrl} alt={player.username} className="player-avatar" />
            <span className="player-name">{player.username}</span>
            {player.status === 'spectator' && '👓'}
        </div>
    );
};

const WinnerGallery = ({ onClose }) => {
    const winnersCollection = useMemo(() => room.collection('winners_v1'), []);
    const winners = useSyncExternalStore(
        (callback) => winnersCollection.subscribe(callback),
        () => winnersCollection.getList()
    ) || [];

    return (
        <div className="winner-gallery" onClick={onClose}>
            <div className="winner-gallery-content" onClick={e => e.stopPropagation()}>
                <button onClick={onClose} style={{float: 'right'}}>X</button>
                <h2>Hall of Fame</h2>
                <ul>
                    {winners.length > 0 ? winners.map(winner => (
                        <li key={winner.id}>
                            <strong>🏆 {winner.username}</strong>
                            <br/>
                            <small>Victorious on: {new Date(winner.created_at).toLocaleDateString()}</small>
                        </li>
                    )) : <li>No winners yet! Will you be the first?</li>}
                </ul>
            </div>
        </div>
    );
};

ReactDOM.render(<App />, document.getElementById('root'));