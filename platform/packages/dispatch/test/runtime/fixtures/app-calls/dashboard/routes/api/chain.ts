import { defineHandler } from 'void';
import { AppCallError, callApp } from 'void/apps';

export const allowApps = ['inbox'];

// Calls the inbox's chain, which calls back here, until dispatch refuses a call.
export const GET = defineHandler(async (c) => {
  try {
    const response = await callApp('inbox', '/api/chain');
    return c.json(['dashboard', ...(await response.json<Array<string>>())]);
  } catch (error) {
    if (error instanceof AppCallError) {
      return c.json(['dashboard', error.code]);
    }
    throw error;
  }
});
