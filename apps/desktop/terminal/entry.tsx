import { createRoot } from "react-dom/client";
import { TerminalApp } from "./App";
const root = document.getElementById("root");
if (!root) throw Error("Terminal root missing");
createRoot(root).render(<TerminalApp />);

window.addEventListener('error',()=>{void window.noscratch?.reportError?.('RENDERER_ERROR').catch(()=>{});});
window.addEventListener('unhandledrejection',()=>{void window.noscratch?.reportError?.('UNHANDLED_REJECTION').catch(()=>{});});
