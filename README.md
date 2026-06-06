# UCL Broadcast Dashboard

A simple, real-time broadcast dashboard and overlay system built with Node.js and WebSockets.

## Project Structure

- `server.js`: The WebSocket server that handles state synchronization between the dashboard and the overlay.
- `dashboard.html`: The control panel for the broadcast.
- `overlay.html`: The visual overlay intended for use in streaming software (like OBS).
- `package.json`: Project metadata and dependencies.

## Setup & Running

1. **Install Dependencies:**
   ```bash
   npm install
   ```

2. **Start the Server:**
   ```bash
   npm start
   ```
   The server will run on `ws://localhost:8080`.

3. **Open the Dashboard:**
   Open `dashboard.html` in your web browser.

4. **Open the Overlay:**
   Open `overlay.html` in your web browser or add it as a Browser Source in your streaming software.

## Features

- Real-time synchronization using WebSockets.
- Persistence of state across overlay reloads.
- Modern UI for both dashboard and overlay.

## License

ISC
