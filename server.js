const WebSocket = require('ws');

const wss = new WebSocket.Server({ port: 8080 });
console.log('Broadcast server running on ws://localhost:8080');

let latestState = null;

wss.on('connection', (ws) => {
  // Send current state to new connections (overlay reload won't lose data)
  if (latestState) {
    ws.send(latestState);
  }

  ws.on('message', (message) => {
    latestState = message.toString();
    wss.clients.forEach((client) => {
      if (client !== ws && client.readyState === WebSocket.OPEN) {
        client.send(latestState);
      }
    });
  });

  ws.on('error', () => {});
});

wss.on('error', (err) => {
  console.error('Server error:', err.message);
});
