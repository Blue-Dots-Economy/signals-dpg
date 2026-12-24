// Loads every provider folder; each folder's index.tsx registers its provider.
// Adding a provider means adding a folder here, with no other file to edit.
import.meta.glob('./*/index.tsx', { eager: true });
