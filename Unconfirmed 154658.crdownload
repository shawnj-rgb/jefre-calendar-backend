const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');

app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Default data
const DEFAULT_DATA = {
  members: [
    { id: 'mom', name: 'Mom', color: '#ec4899', emoji: '👩', points: 0, isParent: true },
    { id: 'dad', name: 'Dad', color: '#3b82f6', emoji: '👨', points: 0, isParent: true },
    { id: 'alex', name: 'Alex', color: '#22c55e', emoji: '👦', points: 0, isParent: false },
    { id: 'harper', name: 'Harper', color: '#f59e0b', emoji: '👦', points: 0, isParent: false }
  ],
  events: [],
  googleCals: [],
  rewards: [],
  behavior: {},
  completedDates: {}
};

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    }
  } catch (e) {}
  return DEFAULT_DATA;
}

function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

// GET all data
app.get('/api/data', (req, res) => {
  res.json(loadData());
});

// POST (replace) all data
app.post('/api/data', (req, res) => {
  const data = req.body;
  if (!data || typeof data !== 'object') {
    return res.status(400).json({ error: 'Invalid data' });
  }
  saveData(data);
  res.json({ success: true });
});

app.get('/', (req, res) => {
  res.send('Jefre Calendar Backend is running');
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
