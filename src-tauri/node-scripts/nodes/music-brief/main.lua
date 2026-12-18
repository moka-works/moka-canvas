-- Write a music brief: one prompt for the whole cue and one per segment.
--
-- The text model is asked for JSON so the segments arrive as a list the canvas
-- can hand on one by one. A model that answers in prose (or wraps the object
-- in a fence) still produces a usable brief: the text becomes both the brief
-- and its single segment, with a warning in the log rather than a failed step.

local INSTRUMENTAL_NOTE = "Instrumental only: no vocals, no lyrics."
local VOCAL_NOTE = "Vocals are allowed."
local MAX_SEGMENTS = 6

local function trim(text)
  return (text:gsub("^%s+", ""):gsub("%s+$", ""))
end

local function first(list)
  return list and list[1] or nil
end

local function non_empty(value)
  return type(value) == "string" and trim(value) ~= ""
end

-- The first JSON object in the answer, whether or not the model dressed it
-- with a code fence or a sentence of its own.
local function decode_object(text)
  local ok, value = pcall(json.decode, text)
  if ok and type(value) == "table" then
    return value
  end
  local from = text:find("{", 1, true)
  local to = text:match(".*()%}")
  if from ~= nil and to ~= nil and to > from then
    local again, parsed = pcall(json.decode, text:sub(from, to))
    if again and type(parsed) == "table" then
      return parsed
    end
  end
  return nil
end

function validate(ctx)
  local scene = first(ctx.inputs.scene)
  if not scene or scene.type ~= "text" then
    ctx.fail("Connect a text node to \"Scene\".", { port = "scene" })
  end
  if trim(scene.text or "") == "" then
    ctx.fail("The connected scene is empty.", { port = "scene" })
  end
end

function run(ctx)
  local scene = trim(first(ctx.inputs.scene).text)
  local segments = math.max(1, math.min(tonumber(ctx.params.segments) or 3, MAX_SEGMENTS))
  local duration = tonumber(ctx.params.durationSeconds) or 30
  local genre = ctx.params.genre or "cinematic"
  local mood = trim(ctx.params.mood or "")
  local instrumental = ctx.params.instrumental
  if instrumental == nil then
    instrumental = true
  end

  local lines = {
    "Write the music brief as JSON for one continuous cue.",
    string.format("Total length: %d seconds.", duration),
    string.format(
      "Segments: %d — split the piece into this many consecutive cues with no gaps or overlaps.",
      segments
    ),
    string.format("Genre: %s.", genre),
    instrumental and INSTRUMENTAL_NOTE or VOCAL_NOTE,
  }
  if mood ~= "" then
    lines[#lines + 1] = "Mood and instrumentation the brief must keep:\n" .. mood
  end
  lines[#lines + 1] =
    "Describe each segment's instrumentation, tempo, dynamics and how it hands off to the next one. " ..
    "Never name songs, artists or copyrighted works."
  lines[#lines + 1] =
    'Return only a JSON object of the form ' ..
    '{"brief": "one paragraph covering the whole cue", "segments": ["prompt for segment 1", ...]} ' ..
    "with exactly the requested number of segment strings."
  lines[#lines + 1] = "Scene:\n" .. scene

  ctx.progress(0.1, "Writing the music brief")
  local asked = ctx.models.composer:generate{
    system = "You write short, concrete music-generation prompts for a composer or a music model. " ..
      "Reply with JSON only, without markdown fences or commentary.",
    prompt = table.concat(lines, "\n"),
    params = { temperature = 0.7, maxTokens = 900 },
  }

  local text = asked.text
  if not non_empty(text) then
    ctx.fail("The music writer returned no prompt.", { slot = "composer" })
  end
  text = trim(text)

  local parsed = decode_object(text)
  local brief = parsed and parsed.brief
  if not non_empty(brief) then
    brief = text
  end
  brief = trim(brief)

  local segment_prompts = {}
  if parsed and type(parsed.segments) == "table" then
    for _, entry in ipairs(parsed.segments) do
      if #segment_prompts >= segments then
        break
      end
      if non_empty(entry) then
        segment_prompts[#segment_prompts + 1] = trim(entry)
      end
    end
  end
  if #segment_prompts == 0 then
    segment_prompts[1] = brief
    ctx.log(
      "warn",
      "the music writer returned no segment list; the brief is used as one segment"
    )
  elseif #segment_prompts < segments then
    ctx.log(
      "warn",
      string.format("asked for %d segments, got %d", segments, #segment_prompts)
    )
  end

  local outputs = {}
  for index, prompt in ipairs(segment_prompts) do
    outputs[index] = { type = "text", text = prompt }
  end

  ctx.progress(0.9, "Done")
  ctx.log(
    "info",
    string.format(
      "wrote a %s music brief of %d segment(s) for %ds",
      genre,
      #segment_prompts,
      duration
    )
  )
  return {
    outputs = {
      prompt = { { type = "text", text = brief } },
      segments = outputs,
    },
    summary = string.format(
      "A %d-segment %s music brief, %ds.",
      #segment_prompts,
      genre,
      duration
    ),
  }
end
