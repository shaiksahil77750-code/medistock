# MediStock Python (Flask) + MongoDB Backend — Local Integration Guide

This folder contains the complete, production-ready **Python (Flask) + MongoDB (PyMongo)** backend connected directly to the MediStock HTML/CSS/JavaScript (React + Vite + Tailwind) frontend.

## Files

| File | Purpose |
| --- | --- |
| `backend/app.py` | Flask REST API matching every frontend endpoint (`/api/*`) and serving the built HTML/CSS/JS frontend from `dist/`. |
| `backend/db.py` | PyMongo database layer, `seed.json` auto-seeding, `scrypt` password hashing, validation, and order/stock business logic. |
| `backend/seed.json` | Exported MediStock catalog (38 tablets & supplies, 4 facilities, sample orders, purchase orders, and settings). |
| `backend/wsgi.py` | WSGI entry point for production servers (`gunicorn backend.wsgi:app`). |
| `backend/requirements.txt` | Python dependencies (`Flask`, `pymongo`, `python-dotenv`, `Werkzeug`, `flask-cors`, `gunicorn`). |
| `backend/test_backend.py` | Automated integration tests covering auth, owner login compatibility, validation, CRUD, billing, cancellation restore, PO receipt, and seed parity. |

## Step-by-Step Local Setup

### 1. Start MongoDB
Install and start MongoDB locally (or create a free MongoDB Atlas cluster):
```bash
# Default local URI
mongodb://localhost:27017
```

### 2. Configure Environment Variables
Create a `.env` file in the project root (copy from `.env.example`):
```env
MONGO_URI=mongodb://localhost:27017
MONGO_DB_NAME=medistock
OWNER_EMAIL=owner@gmail.com
OWNER_PASSWORD=owners@1234
ALLOWED_ORIGIN=http://localhost:5173
FLASK_PORT=5000
```

### 3. Install Frontend & Python Dependencies
```bash
# Frontend packages
npm install

# Python virtual environment + backend packages
python -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r backend/requirements.txt
```

### 4. Build the Frontend & Run Full Stack via Flask (Single Server)
```bash
npm run build
python backend/app.py
```
Open **`http://localhost:5000`** — Flask serves the compiled HTML, CSS, JavaScript, images, and `/api/*` REST endpoints connected to MongoDB. On first boot it automatically creates indexes and seeds all 38 supplies, 4 facilities, sample orders, and the owner login (`owner@gmail.com` / `owners@1234`).

### 5. Optional Development Mode (Hot Reload Frontend + Live Flask API)
Terminal 1 (Flask API + MongoDB on port 5000):
```bash
python backend/app.py
```
Terminal 2 (Vite dev server proxying `/api` to Flask):
```bash
VITE_API_PROXY_TARGET=http://127.0.0.1:5000 npx vite
```
Open **`http://localhost:5173`**.

### 6. Run Tests
```bash
python3 -m py_compile backend/db.py backend/app.py backend/wsgi.py backend/test_backend.py
python3 -m unittest backend/test_backend.py -v
```
