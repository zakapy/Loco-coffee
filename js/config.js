/* Где работает сервер Loco.
   'browser' — демо-версия (GitHub Pages): код из server/ и база работают прямо в браузере, данные хранятся только на этом устройстве.
   'server'  — настоящий сервер. Если сайт раздаёт server/server.js, это значение подставляется само, а LC_API остаётся пустым.
   Если интерфейс лежит отдельно от сервера, укажите здесь 'server' и адрес в LC_API, например 'https://api.example.com'. */
window.LC_BACKEND = 'browser';
window.LC_API = '';
window.LC_DEMO = window.LC_DEMO || false;   // старый тестовый режим панелей, не используется
