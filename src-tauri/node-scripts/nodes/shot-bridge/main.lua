-- Film the bridge between two shots.
--
-- The previous shot's last frame and the next shot's first frame travel as
-- the request's first and last frame, so the clip has to open and land on
-- them. The prompt names the transition the reader chose and folds in any
-- action beat and camera direction, leaving the two ends to the pictures.

local TRANSITIONS = {
  ["match cut"] = "a seamless match cut: keep framing, light and movement continuous across the join",
  ["whip pan"] = "a fast whip pan that sweeps out of the first frame and settles into the last",
  ["push in"] = "a steady push in that closes the distance to the subject",
  ["pull out"] = "a steady pull out that opens the frame around the subject",
  ["orbit"] = "a smooth arc around the subject that keeps them centred",
  drift = "a slow drifting move with gentle parallax",
  dissolve = "a soft matching dissolve between the two moments",
}

local function trim(text)
  return (text:gsub("^%s+", ""):gsub("%s+$", ""))
end

local function first(list)
  return list and list[1] or nil
end

local function joined_texts(list)
  local parts = {}
  for _, entry in ipairs(list or {}) do
    if entry.type == "text" and trim(entry.text or "") ~= "" then
      parts[#parts + 1] = trim(entry.text)
    end
  end
  return table.concat(parts, "\n")
end

function validate(ctx)
  local tail = first(ctx.inputs.tailFrame)
  if not tail or tail.type ~= "image" or tail.assetId == nil then
    ctx.fail("Connect the previous shot's last frame to \"Tail frame\".", { port = "tailFrame" })
  end
  local head = first(ctx.inputs.headFrame)
  if head ~= nil and (head.type ~= "image" or head.assetId == nil) then
    ctx.fail("\"Head frame\" needs an image.", { port = "headFrame" })
  end
end

function run(ctx)
  local tail = first(ctx.inputs.tailFrame)
  local head = first(ctx.inputs.headFrame)
  local beat = joined_texts(ctx.inputs.beat)
  local transition = ctx.params.transition or "match cut"
  local move = TRANSITIONS[transition] or transition
  local camera = trim(ctx.params.motion or "")

  local lines = {
    "One continuous video shot that bridges two consecutive shots of the same scene.",
    "Open exactly on the first frame." ..
      (head ~= nil and " Land exactly on the last frame."
        or " Carry the move forward from it."),
    string.format("Transition: %s.", move),
  }
  if beat ~= "" then
    lines[#lines + 1] = "Action: " .. beat
  end
  if camera ~= "" then
    lines[#lines + 1] = "Camera and staging direction: " .. camera
  end
  lines[#lines + 1] =
    "Keep character identity, wardrobe, props, lighting, weather and background continuous across the move. " ..
    "No cuts, no captions, no text, no watermark."

  local inputs = { { role = "firstFrame", assetId = tail.assetId } }
  if head ~= nil then
    inputs[#inputs + 1] = { role = "lastFrame", assetId = head.assetId }
  end
  local request = { prompt = table.concat(lines, "\n"), inputs = inputs }
  local seconds = tonumber(ctx.params.seconds)
  if seconds ~= nil then
    request.params = { seconds = seconds }
  end

  ctx.progress(0.1, "Filming the bridge")
  local asked = ctx.models.camera:generate(request)
  local item = asked.items and asked.items[1]
  if item == nil or item.assetId == nil then
    ctx.fail("The video model returned no clip for the bridge.", { slot = "camera" })
  end

  ctx.progress(1, "Done")
  ctx.log(
    "info",
    string.format(
      "bridged two shots with a %s%s",
      transition,
      head ~= nil and " and a closing frame" or ""
    )
  )
  return {
    outputs = {
      clip = { { type = "video", assetId = item.assetId } },
    },
    summary = "A " .. transition .. " bridge"
      .. (head ~= nil and " into the next shot's first frame."
        or " continuing from the tail frame."),
  }
end
