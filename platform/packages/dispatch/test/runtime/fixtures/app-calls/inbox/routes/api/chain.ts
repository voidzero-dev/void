import { defineHandler } from 'void';
import { AppCallError, callApp } from 'void/apps';

export const allowApps = ['dashboard'];

// Calls the dashboard's chain, which calls back here, until dispatch refuses a call.
export const GET = defineHandler(async (c) => {
  try {
    const response = await callApp('dashboard', '/api/chain');
    return c.json(['inbox', ...(await response.json<Array<string>>())]);
  } catch (error) {
    if (error instanceof AppCallError) {
      return c.json(['inbox', error.code]);
    }
    throw error;
  }
});
