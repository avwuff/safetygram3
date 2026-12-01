-- Calls saved before they had a uniform description get one (see CallExtra in packages/shared/src/calls.ts):
-- {scope, video, outcome, duration, reason} from what each source kept: tdlib's {duration, video, reason: callDiscardReason*},
-- a JSON export's {duration, reason: hangup|missed|busy|disconnect, action: phone_call|group_call}, an HTML export's or
-- Safetygram v1's {type} (nothing known). Other keys (author, viaBot) are kept.

-- 1. Reason and duration in one spelling.
UPDATE messages SET extra_json = json_set(coalesce(extra_json, '{}'),
    '$._r', CASE lower(replace(coalesce(json_extract(extra_json, '$.reason'), ''), 'callDiscardReason', ''))
      WHEN 'missed' THEN 'missed'
      WHEN 'declined' THEN 'declined'
      WHEN 'busy' THEN 'busy'
      WHEN 'disconnected' THEN 'disconnected'
      WHEN 'disconnect' THEN 'disconnected'
      WHEN 'hungup' THEN 'hung_up'
      WHEN 'hangup' THEN 'hung_up'
      WHEN 'upgradetogroupcall' THEN 'upgraded'
    END,
    '$._d', CASE WHEN CAST(json_extract(extra_json, '$.duration') AS INTEGER) > 0 THEN CAST(json_extract(extra_json, '$.duration') AS INTEGER) END)
  WHERE kind = 'call' AND json_extract(coalesce(extra_json, '{}'), '$.scope') IS NULL;

-- 2. Video chats from JSON exports ("group_call": started, or ended once it has a duration).
UPDATE messages SET extra_json = json_remove(json_set(extra_json,
    '$.scope', 'video_chat',
    '$.video', json('false'),
    '$.outcome', 'unknown',
    '$.duration', json_extract(extra_json, '$._d'),
    '$.event', CASE WHEN json_extract(extra_json, '$._d') > 0 THEN 'ended' ELSE 'started' END),
    '$._r', '$._d', '$.action', '$.reason', '$.type')
  WHERE kind = 'call' AND json_extract(extra_json, '$.scope') IS NULL AND json_extract(extra_json, '$.action') = 'group_call';

-- 3. One-to-one calls.
UPDATE messages SET extra_json = json_remove(json_set(extra_json,
    '$.scope', 'private',
    '$.video', json(CASE WHEN json_extract(extra_json, '$.video') THEN 'true' ELSE 'false' END),
    '$.outcome', CASE
      WHEN json_extract(extra_json, '$._d') > 0 THEN 'answered'
      WHEN json_extract(extra_json, '$._r') = 'missed' THEN 'missed'
      WHEN json_extract(extra_json, '$._r') = 'declined' THEN 'declined'
      WHEN json_extract(extra_json, '$._r') = 'busy' THEN 'busy'
      WHEN json_extract(extra_json, '$._r') = 'disconnected' THEN 'failed'
      ELSE 'unknown'
    END,
    '$.duration', json_extract(extra_json, '$._d'),
    '$.reason', json_extract(extra_json, '$._r')),
    '$._r', '$._d', '$.action', '$.type')
  WHERE kind = 'call' AND json_extract(extra_json, '$.scope') IS NULL;
