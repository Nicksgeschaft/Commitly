// Startet die App, macht nach ein paar Sekunden einen Screenshot und beendet sich. Aufruf: electron tools/snap.js <out.png>
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
app.setPath('userData', require('path').join(app.getPath('appData'), 'Commitly'));
require('../main.js');
app.whenReady().then(() => setTimeout(async () => {
  const w = BrowserWindow.getAllWindows()[0];
  if (process.env.SNAP_JS) { await w.webContents.executeJavaScript(process.env.SNAP_JS); await new Promise(r => setTimeout(r, +(process.env.SNAP_WAIT || 2500))); }
  const img = await w.webContents.capturePage();
  fs.writeFileSync(process.argv[process.argv.length - 1], img.toPNG());
  app.exit(0);
}, 4000));
