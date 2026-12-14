// Native browser UI; no page injection or provider capability is added.
export async function configureSidePanel(api:Pick<typeof chrome.sidePanel,"setPanelBehavior">=chrome.sidePanel){
  await api.setPanelBehavior({openPanelOnActionClick:true});
}
