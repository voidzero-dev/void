import { defineHandler } from 'void';
import { storage } from 'void/storage';

export const GET = defineHandler(async () => {
  const listed = await storage.list();
  return {
    objects: listed.objects
      .map((object) => ({ key: object.key, size: object.size }))
      .sort((a, b) => a.key.localeCompare(b.key)),
  };
});
