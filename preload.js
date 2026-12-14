const { contextBridge, ipcRenderer } = require('electron');
const inv = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);

contextBridge.exposeInMainWorld('api', {
  getSettings: inv('settings:get'), setSettings: inv('settings:set'),
  pickRepo: inv('repo:pick'), openRepo: inv('repo:open'),
  status: inv('repo:status'), branches: inv('repo:branches'), log: inv('repo:log'),
  diff: inv('repo:diff'), stage: inv('repo:stage'), unstage: inv('repo:unstage'), discard: inv('repo:discard'),
  commit: inv('repo:commit'), fetch: inv('repo:fetch'), pull: inv('repo:pull'), push: inv('repo:push'),
  checkout: inv('repo:checkout'), newBranch: inv('repo:newBranch'), reveal: inv('repo:reveal'),
  branchList: inv('repo:branchList'), graph: inv('repo:graph'), search: inv('repo:search'), show: inv('repo:show'), showFile: inv('repo:showFile'), switchBranch: inv('repo:switch'), fileSig: inv('repo:fileSig'), menu: inv('menu:show'), copy: inv('clip:write'), showInFolder: inv('repo:showInFolder'), ignore: inv('repo:ignore'), stashFiles: inv('repo:stashFiles'), savePatch: inv('repo:savePatch'), confirm: inv('repo:confirm'), gitRun: inv('repo:run'), updateCheck: inv('update:check'), updateInstall: inv('update:install'), version: inv('app:version'),
  searchStart: inv('search:start'), searchPause: inv('search:pause'), searchResume: inv('search:resume'), searchCancel: inv('search:cancel'),
  onSearch: (cb) => { ipcRenderer.on('search:chunk', (_e, id, list) => cb('chunk', id, list)); ipcRenderer.on('search:done', (_e, id, info) => cb('done', id, info)); }, openFile: inv('repo:openFile'),
  claudeSuggest: inv('claude:suggest'), claudeReview: inv('claude:review'),
});
