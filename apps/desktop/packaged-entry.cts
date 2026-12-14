// Packaged application entry (copied to Contents/Resources/app/entry.cjs).
import { start } from './terminal/startup.cjs';
process.env.SLACK_TERMINAL_INSTALLED='1';
void start();
