import { ipcRenderer } from 'electron'
import type { PreloadApi } from '../api-types'

export const giteaApi = {
  connect: (args) => ipcRenderer.invoke('gitea:connect', args),
  disconnect: (): Promise<void> => ipcRenderer.invoke('gitea:disconnect'),
  status: () => ipcRenderer.invoke('gitea:status'),
  prDetails: (args) => ipcRenderer.invoke('gitea:prDetails', args),
  prComments: (args) => ipcRenderer.invoke('gitea:prComments', args),
  addPRComment: (args) => ipcRenderer.invoke('gitea:addPRComment', args),
  updatePRComment: (args) => ipcRenderer.invoke('gitea:updatePRComment', args),
  deletePRComment: (args) => ipcRenderer.invoke('gitea:deletePRComment', args),
  updatePR: (args) => ipcRenderer.invoke('gitea:updatePR', args),
  closePR: (args) => ipcRenderer.invoke('gitea:closePR', args),
  reopenPR: (args) => ipcRenderer.invoke('gitea:reopenPR', args),
  mergePR: (args) => ipcRenderer.invoke('gitea:mergePR', args)
} satisfies PreloadApi['gitea']
