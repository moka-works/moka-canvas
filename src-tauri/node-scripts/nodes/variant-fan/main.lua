-- Draw one variant of a shared prompt per line of direction.
--
-- Each direction is one image call, so the node is a small fan-out an image
-- model cannot do on its own: the same prompt, a few competing directions, all
-- returned on one many-output port. A variant that fails is reported and the
-- rest still land; only an empty result fails the step.

local MAX_VARIANTS = 4

local function trim(text)
  return (text:gsub("^%s+", ""):gsub("%s+$", ""))
end

local function first(list)
  return list and list[1] or nil
end

local function non_empty_lines(text)
  local lines = {}
  for line in (text or ""):gmatch("[^\r\n]+") do
    local clean = trim(line)
    if clean ~= "" then
      lines[#lines + 1] = clean
    end
  end
  return lines
end

local function failure_message(error)
  if type(error) == "table" and error.message ~= nil then
    return tostring(error.message)
  end
  return tostring(error)
end

function validate(ctx)
  local input = first(ctx.inputs.prompt)
  if not input or input.type ~= "text" then
    ctx.fail("Connect a text node to \"Prompt\".", { port = "prompt" })
  end
  if trim(input.text or "") == "" then
    ctx.fail("The connected prompt is empty.", { port = "prompt" })
  end
end

function run(ctx)
  local base = trim(first(ctx.inputs.prompt).text)
  local count = tonumber(ctx.params.count) or 2
  local directions = non_empty_lines(ctx.params.directions)

  if #directions == 0 then
    local wanted = math.max(1, math.min(count, MAX_VARIANTS))
    for index = 1, wanted do
      directions[index] = ""
    end
  elseif #directions > MAX_VARIANTS then
    ctx.log(
      "warn",
      string.format(
        "%d directions were given; only the first %d are drawn.",
        #directions,
        MAX_VARIANTS
      )
    )
    local kept = {}
    for index = 1, MAX_VARIANTS do
      kept[index] = directions[index]
    end
    directions = kept
  end

  local references = {}
  for _, ref in ipairs(ctx.inputs.references or {}) do
    if ref.type == "image" and ref.assetId ~= nil then
      references[#references + 1] = { role = "reference", assetId = ref.assetId }
    end
  end

  local images = {}
  local failures = {}
  for index, direction in ipairs(directions) do
    local label = direction == "" and string.format("Variant %d", index)
      or string.format("Variant %d: %s", index, direction)
    ctx.progress((index - 1) / #directions, label)

    local prompt = base
    if direction ~= "" then
      prompt = base .. "\nVariant direction: " .. direction
    end
    local request = { prompt = prompt, params = { count = 1 } }
    if #references > 0 then
      request.inputs = references
    end

    local ok, answer = pcall(function()
      return ctx.models.painter:generate(request)
    end)
    if ok then
      local item = answer.items and answer.items[1]
      if item ~= nil and item.assetId ~= nil then
        images[#images + 1] = { type = "image", assetId = item.assetId }
      else
        failures[#failures + 1] = string.format("variant %d returned no image", index)
        ctx.log("warn", failures[#failures])
      end
    else
      failures[#failures + 1] =
        string.format("variant %d failed: %s", index, failure_message(answer))
      ctx.log("warn", failures[#failures])
    end
  end

  if #images == 0 then
    ctx.fail(
      "No variant could be drawn: " .. (failures[1] or "the painter returned nothing"),
      { slot = "painter", failures = failures }
    )
  end

  ctx.progress(1, "Done")
  ctx.log(
    "info",
    string.format("drew %d of %d variant(s)", #images, #directions)
  )
  return {
    outputs = { images = images },
    summary = string.format("%d variant(s) of the prompt.", #images),
  }
end
