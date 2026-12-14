import { app } from 'electron';
import desktop from './terminal/desktop.cjs';
function receipt(value: Record<string, unknown>): void {process.stdout.write(JSON.stringify(value)+'\n');}
function errorMessage(error: unknown): unknown {return typeof error==='object'&&error!==null&&'message' in error?error.message:undefined;}
// The development desktop entry runs only the Noscratch terminal management client.
desktop.startTerminalApp().catch((error: unknown)=>{receipt({event:'desktop-failed',error:errorMessage(error),pid:process.pid});app.exit(1);});
