try {
  const Database = require('better-sqlite3');
  console.log("better-sqlite3 loaded successfully!");
  const db = new Database(':memory:');
  console.log("InMemory Database initialized successfully!");
  db.close();
  console.log("Database closed successfully!");
} catch (e) {
  console.error("Failed to load or run better-sqlite3:", e);
}
