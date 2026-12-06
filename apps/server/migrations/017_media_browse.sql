-- The Media page lists photos, videos and GIFs from every chat, newest first.
CREATE INDEX messages_visual ON messages (date) WHERE kind IN ('photo', 'video', 'video_note', 'animation');
