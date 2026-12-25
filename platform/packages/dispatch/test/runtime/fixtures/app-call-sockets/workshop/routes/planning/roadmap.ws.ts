import { defineRoom } from 'void/ws';
import { note } from '../../src/log';
import { anything } from '../../src/messages';

// A room for people: no allowApps.
export default defineRoom({
  messages: { client: anything, server: anything },
  onConnect: (ctx) => note('roadmap onConnect', ctx),
});
