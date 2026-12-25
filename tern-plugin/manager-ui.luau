local ui = tern.ui
local settings = require("./settings")
local modes = { new = "New bot", edit = "Settings", duplicate = "Duplicate bot", template = "Save as template", fromTemplate = "New bot" }
local function button(label, command, icon, variant, title)
	return ui.button(label, { icon = icon, variant = variant, title = title, aria = title, actions = { click = command } })
end
local function quiet(label, command, icon, title) return button(label, command, icon, "quiet", title) end
local function main(label, command, icon) return button(label, command, icon, "primary") end
local function spacer() return ui.node("row", { grow = 1 }) end
local function bar(children) return ui.node("row", { gap = "sm", wrap = true }, children) end
-- Keep the controls beside their labels on wide windows. Main and dock share
-- the same margins, and collapse to the full pane width on a phone.
local function region(children, width)
	local page = ui.node("col", { key = "page", gap = "lg", basis = 1, max = { w = width } }, children)
	return ui.col({ ui.node("row", { key = "wrap", align = "start", gap = "none" }, { spacer(), page, spacer() }) })
end
local function title(text) return ui.text({ ui.span(text, "title") }) end
local function muted(text) return ui.text({ ui.span(text, "muted") }) end
local function back(cmd, label) return quiet(label or "Back", cmd, "arrow-left") end
local function avatar(name, id)
	local first, second = name:match("^(%S+)%s+(%S+)")
	local initials = if second then first:sub(1, utf8.offset(first, 2) - 1) .. second:sub(1, utf8.offset(second, 2) - 1) else name
	return ui.node("avatar", { variant = "square", text = initials:upper(), seed = id, title = name })
end
local function row(label, hint, controls)
	return ui.node("field", { variant = "row", label = label, hint = hint }, controls)
end
local function clickable(node, command)
	-- Actionable nodes otherwise size to their text and push trailing buttons off-screen.
	node.p.actions, node.p.min, node.p.max = { click = command }, { w = 1 }, { w = 1 }
	return node
end
local function destination(label, hint, command, extra)
	local controls = { quiet("", command, "chev-r", "Open " .. label) }
	if extra then table.insert(controls, extra) end
	return clickable(row(label, hint, controls), command)
end
local function clip(text, limit)
	local pos = utf8.offset(text, limit + 1)
	return if pos and pos <= #text then text:sub(1, pos - 1) .. "…" else text
end
local function shorten(text, limit) return clip(text:gsub("%s+", " "), limit) end
local function changeLine(change, limit)
	local before, after = change.before:gsub("%s+", " "), change.after:gsub("%s+", " ")
	if before == after then return ui.text({ ui.span(change.label .. ": ", "strong"), ui.span("Edited", "muted") }) end
	local old, new = clip(before, limit), clip(after, limit)
	-- Long paths and instructions can differ only beyond the initial preview.
	if old == new then
		local start = 1
		for i, point in utf8.codes(before) do
			if after:byte(i) == nil or utf8.codepoint(after, i) ~= point then break end
			start = i
		end
		local pos = utf8.offset(before, -12, start) or 1
		local prefix = if pos > 1 then "…" else ""
		old, new = prefix .. clip(before:sub(pos), limit), prefix .. clip(after:sub(pos), limit)
	end
	return ui.text({ ui.span(change.label .. ": ", "strong"), ui.span(old .. " → ", "muted"), ui.span(new) })
end
local function entry(s, label, multi, placeholder, secret)
	return ui.node(if multi then "editor" else "input", { key = "entry", text = s.text, cursor = s.cursor, anchor = s.anchor,
		aria = label, variant = "field", min = if multi then { h = "5lines" } else nil, maxLines = 12,
		placeholder = placeholder or "Type here", secret = secret })
end
local function choice(key, label, options, value)
	return ui.node("select", { key = key, aria = label, options = options, value = value })
end
local function fieldControl(r, i, narrow)
	local controls, hint = {}, r.summary
	local key = "setting" .. i
	if r.on ~= nil then
		-- A switch already handles clicks on its label. An enclosing click action
		-- would also fire on the knob, flipping the new value straight back.
		hint = hint or r.hint
		if r.default then hint ..= " · Default: " .. r.default end
		table.insert(controls, ui.node("switch", { key = key, label = r.label, hint = hint, on = r.on,
			grow = 1, basis = 0, min = { h = if narrow then "4lines" else "3lines" } }))
		if r.reset then table.insert(controls, quiet("", "reset=" .. i, "undo", "Reset to " .. r.default)) end
		return ui.row(controls)
	elseif r.options then
		local options, current = {}, nil
		for j, value in r.options do
			local label = if value == "" or value == "inherit" then r.fallback or "Profile default" else value:sub(1, 1):upper() .. value:sub(2)
			if r.key == "defaultProject" and value ~= "" then label = value end
			table.insert(options, { value = tostring(j), label = label })
			if value == r.value then current = tostring(j) end
		end
		table.insert(controls, choice(key, r.label, options, current))
		if r.key ~= "preset" and r.key ~= "defaultProject" then hint = nil end
	elseif r.target or r.project then
		return destination(r.label, hint, "field=" .. i, if r.remove then quiet("", "remove=" .. i, "trash", "Remove " .. r.label) else nil)
	elseif not r.readonly then
		if r.default then
			hint = r.summary or (if r.value == "" then r.default else r.value)
		end
		if not r.undo then table.insert(controls, quiet("Edit", "field=" .. i, nil, "Edit " .. r.label)) end
	end
	if r.remove then
		table.insert(controls, quiet(if r.undo then "Undo" else "", "remove=" .. i, if r.undo then "undo" else "trash", if r.undo then "Keep " .. r.label else "Remove " .. r.label))
	end
	if r.default then
		if r.reset then
			table.insert(controls, quiet("", "reset=" .. i, "undo", "Reset to " .. r.default))
			hint = hint .. " · Default: " .. r.default
		else hint ..= " · Default" end
	end
	if hint and not r.default and not r.project and r.key ~= "name" then hint = shorten(hint, if narrow then 64 else 115) end
	local node = row(r.label, hint, controls)
	if not r.readonly and not r.options and not r.undo then return clickable(node, "field=" .. i) end
	return node
end

local function review(s, cx, add)
	local form, narrow = s.form, cx.cols < 85
	local name = form.fields.name.value
	local mode = form.draft.mode
	if name ~= "" then
		add(ui.row({ avatar(name, form.fields.id.value), ui.lines({ title(name), muted(modes[mode]) }) }))
	else add(title(modes[mode])) end
	local nav, options, active = {}, {}, nil
	for i, g in form.groups do
		local id = "group" .. i
		if form.group == g.name then active = id end
		table.insert(nav, ui.node("item", { key = id, icon = g.icon, label = g.name, actions = { click = "group=" .. i } }))
		table.insert(options, { value = id, label = g.name, icon = g.icon })
	end
	local body = {}
	local function put(n) table.insert(body, n) end
	local section = form.section
	if section then
		local heading = if form.project then form.project elseif section == "rerank" then "Reranker settings" else form.fields[section].label
		local parent = if form.project then "Projects" elseif section == "rerank" then "Search" else form.group
		put(bar({ back("up", if narrow then "Back" else parent), title(heading) }))
	elseif not narrow then put(title(form.group)) end
	if settings.collections[section] and not form.project then
		local notes = { env = "Existing values stay hidden. Changes take effect after saving.", projects = "Each project opens in its own folder on this host.", roles = "Choose a model for each worker role. Other roles use the profile." }
		put(muted(notes[section]))
		put(bar({ button("Add " .. settings.collections[section], "add", "plus") }))
	elseif section == "rerank" then put(muted("Uses the local reranker. Install it on the host before enabling."))
	elseif not section and form.group == "Permissions" then put(muted("Controls model tool calls, not background tasks or operating system access."))
	elseif not section and form.group == "Identity" and form.fields.name.value == "" then put(muted("Start with a display name. You can change the suggested ID until you save.")) end
	local rows = {}
	for i, r in settings.rows(form) do table.insert(rows, fieldControl(r, i, narrow)) end
	put(ui.node("col", { key = "fields", gap = "none" }, rows))
	if form.returnRow then
		local parent = if narrow then "main.wrap.page" else "main.wrap.page.panels.content"
		cx:frame({ { "reveal", parent .. ".fields." .. (form.returnRow - 1), "nearest" } })
		form.returnRow = nil
	end
	if narrow then
		add(bar({ choice("sections", "Settings section", options, active) }))
		for _, node in body do add(node) end
	else
		local pane = ui.node("col", { key = "content", gap = "md", grow = 1, basis = 0 }, body)
		add(ui.node("row", { key = "panels", align = "start", gap = "lg" }, {
			ui.node("list", { key = "sections", selected = "main.wrap.page.panels.sections." .. active, basis = 0.28, max = { w = "28ch" } }, nav), pane,
		}))
	end
	local n = #settings.changes(form)
	if mode == "edit" and n == 0 then
		return { quiet("More", "botMenu", "more"), spacer(), main("Done", "home", "check") }
	end
	local dock = { quiet("Cancel", "leave"), spacer() }
	if n > 0 and cx.cols >= 42 then table.insert(dock, muted(if n == 1 then "1 change" else n .. " changes")) end
	table.insert(dock, main("Review save", "check", "check"))
	return dock
end

local function home(s, cx, add)
	local narrow = cx.cols < 77
	local head = { title("Bot Manager"), spacer(), quiet("", "home", "repeat", "Refresh bots") }
	local archived, count = 0, 0
	for _, b in s.list.bots do if b.archived then archived += 1 else count += 1 end end
	local create = main("New bot", "newBot", "plus")
	if count > 0 then table.insert(head, create) end
	local links = { quiet("Shared spaces", "spaces", "users") }
	if archived > 0 then table.insert(links, quiet("Archived (" .. archived .. ")", "archived", "inbox")) end
	if not narrow then table.insert(head, 3, table.remove(links, 1)) end
	add(bar(head))
	if s.notice then add(ui.text({ ui.span(s.notice, "success") })) end
	if #links > 0 then add(bar(links)) end
	if count == 0 then
		add(ui.node("empty", { icon = "brain", title = if archived > 0 then "No active bots" else "Create your first bot",
			text = if archived > 0 then "Restore an archived bot or create a new one." else "Start with an interview, a template or manual setup." }, { create }))
		return
	end
	add(ui.rule(if count == 1 then "1 bot" else count .. " bots"))
	for i, bot in s.list.bots do
		if bot.archived then continue end
		local meta = bot.id .. " · " .. bot.preset
		if bot.id == s.list.defaultAgent then meta ..= " · Default bot" end
		local name = ui.lines({ ui.text({ ui.span(bot.name, "strong") }), muted(meta) })
		local identity = { avatar(bot.name, bot.id), name, spacer() }
		local tools = ui.node("buttons", { label = "Manage " .. bot.name }, {
			button("Sessions", "sessions=" .. i, "message"), button("Colleagues", "colleagues=" .. i, "users"),
			button(if cx.cols < 40 then "" else "Settings", "edit=" .. i, "gear", nil, "Settings for " .. bot.name),
		})
		local open = button("Open", "open=" .. i, "play")
		if narrow then
			table.insert(identity, open)
			add(ui.node("col", { gap = "sm" }, { ui.row(identity), bar({ tools }) }))
		else
			table.insert(identity, tools); table.insert(identity, open)
			add(ui.row(identity))
		end
	end
end

local function view(s, cx)
	local rows, dock = {}, {}
	local function add(node) table.insert(rows, node) end
	if s.busy then return { main = ui.col({ ui.progress(nil, s.busy) }) } end
	local editing = s.page == "field" or s.page == "interview" or (s.page == "menu" and s.menu.input)
	if s.error and not editing then add(ui.text({ ui.span(s.error, "error") })) end
	if s.page == "home" then home(s, cx, add)
	elseif s.page == "menu" then
		local menu = s.menu
		add(title(menu.title))
		if menu.detail then add(ui.text(menu.detail)) end
		local items, commands = {}, {}
		for i, item in menu.items do
			local cmd, page = "menuItem=" .. i, item.action.page
			if item.choice then
				local c, options = item.choice, {}
				for j, opt in c.options do table.insert(options, { value = tostring(j), label = opt.label }) end
				local node = row(c.label, c.hint, { choice("menuChoice" .. i, c.label, options, tostring(c.selected + 1)) })
				if cx.cols < 58 then node.p.variant = "stacked" end
				table.insert(items, node)
			elseif page == "decision" or page == "publish" or page == "archive" or page == "removeMember" or page == "saveMember" or page == "restore" then
				local destructive = page == "archive" or page == "removeMember" or item.action.decision == "retract"
				table.insert(commands, button(item.label, cmd, nil, if destructive then "danger" elseif item.action.decision == "reject" then "default" else "primary"))
			else
				table.insert(items, destination(item.label, item.detail, cmd))
			end
		end
		if #items > 0 then
			add(ui.node("col", { gap = if cx.cols < 58 and menu.items[1].choice then "lg" else "xs" }, items))
		elseif #commands == 0 and not menu.input and menu.back and menu.back.page == "chat" then
			add(muted("No messages available to share yet."))
		end
		if #commands > 0 then add(bar(commands)) end
		if menu.input then
			add(ui.text(menu.input.label)); add(entry(s, menu.title, menu.input.multiline))
			dock = { quiet("Cancel", "menuBack"), spacer(), main("Continue", "menuApply", "arrow-right") }
		else
			dock = { back("menuBack", if s.preview then "Edit" else "Back") }
			if menu.back then table.insert(dock, quiet("All bots", "home", "grid")) end
		end
	elseif s.page == "newBot" then
		add(title("New bot"))
		add(bar({ main("AI interview", "ai", "sparkle"), button("Manual setup", "new", "sliders") }))
		add(muted("Describe the role to OMP or choose the settings yourself. Review before saving."))
		if #s.list.templates > 0 then add(ui.rule("From template")) end
		for i, item in s.list.templates do
			local about = if item.id == "builtin:pm" then "Built in · Plans, decisions and progress"
				elseif item.id == "builtin:assistant" then "Built in · Everyday help, no coding prompt"
				else item.id
			add(row(item.name, about, { button("Use template", "fromTemplate=" .. i, "plus") }))
		end
		local heading = false
		for i, b in s.list.bots do
			if b.archived then continue end
			if not heading then add(ui.rule("Duplicate a bot")); heading = true end
			add(row(b.name, b.id, { quiet("Duplicate", "duplicate=" .. i, "copy") }))
		end
		dock = { back("home", "Bots") }
	elseif s.page == "bot" then
		add(title(s.bot.name))
		add(bar({ button("Duplicate", "duplicate", "copy"), button("Save as template", "template", "save") }))
		add(muted("Copies omit private SOUL, environment, history and workspace."))
		add(ui.rule("")); add(row("Archive bot", "Hide this bot without stopping it or deleting its history.", { button("Archive", "archive", "inbox") }))
		dock = { back("review", "Settings") }
	elseif s.page == "archived" then
		add(title("Archived bots"))
		for i, b in s.list.bots do if b.archived then add(row(b.name, b.id, { button("Restore", "restore=" .. i, "undo") })) end end
		dock = { back("home", "Bots") }
	elseif s.page == "archive" or s.page == "restore" then
		local label = if s.page == "archive" then "Archive" else "Restore"
		add(title(label .. " " .. s.bot.name .. "?"))
		add(muted("Conversations and memory stay intact. Running sessions are not interrupted."))
		dock = { quiet("Cancel", if s.page == "archive" then "botMenu" else "archived"), spacer(), button(label, "confirm", nil, if s.page == "archive" then "danger" else "primary") }
	elseif s.page == "review" then dock = review(s, cx, add)
	elseif s.page == "models" then
		add(title("Choose a model"))
		local link = s.form.fields.linkModels
		if link then
			add(muted(if link.value == "on" then "New profile with the host’s models.yml." else "New profile without host models.yml. For custom providers, enable linking in Models first."))
		end
		add(ui.node("input", { key = "entry", icon = "search", text = s.text, cursor = s.cursor, anchor = s.anchor, placeholder = "Filter models" }))
		local matches, query = {}, s.text:lower()
		for i, model in s.models do
			if model:lower():find(query, 1, true) then table.insert(matches, ui.node("item", { key = "model" .. i, label = model, icon = "sparkle" })) end
		end
		add(ui.node("list", { key = "models", filter = s.text, empty = if #s.models == 0 then "No models available. Use Profile default and sign in under the bot’s profile." else "No matches. Try another name.", virtual = true }, matches))
		dock = { back("modelBack") }
		if s.editor.key == "model" then table.insert(dock, quiet("Use profile default", "inherit")) end
	elseif s.page == "field" or s.page == "interview" then
		local r = s.editor
		add(title(if r then r.label else "AI interview"))
		if not r then add(ui.text(s.question)) elseif r.hint then add(muted(r.hint)) end
		if r and r.browse then
			local actions = { button("Browse models", "browse", "search") }
			if r.key == "model" then table.insert(actions, quiet("Use profile default", "inherit")) end
			add(bar(actions))
		end
		add(entry(s, if r then r.label else "Interview answer", not r or r.multiline, if r then r.default else "Describe what you need", r and r.secret))
		dock = { quiet("Cancel", if r then "cancelField" else "newBot"), spacer(), main(if not r then "Send" elseif r.nextStep then "Continue" else "Apply", "apply", if r then "check" else "send") }
	elseif s.page == "check" or s.page == "discard" then
		local save = s.page == "check"
		local f = s.form.fields
		add(title(if save then "Save " .. f.name.value .. "?" elseif s.form.interview then "Discard this interview draft?" else "Discard changes?"))
		if save then
			add(ui.kv({ { "ID", f.id.value }, { "Model", if f.model.value ~= "" then f.model.value else "Profile default" }, { "Tool access", f.preset.value } }))
		end
		local changed = settings.changes(s.form)
		if #changed > 0 then
			local lines = {}
			for _, change in changed do table.insert(lines, changeLine(change, if cx.cols < 85 then 36 else 64)) end
			add(ui.lines(lines))
		elseif f.instructions.value ~= "" then add(ui.text(f.instructions.value)) end
		add(muted(if save then "Save on the connected host. Changes apply on the next launch." else "Unsaved edits will be lost."))
		dock = { back("review"), spacer(), button(if save then "Save" else "Discard", if save then "save" else "home", nil, if save then "primary" else "danger") }
	end
	if editing then
		if s.error then add(ui.text({ ui.span(s.error, "error") })) end
		-- Keep the phone's thumb bar, but don't send a mouse across an empty pane.
		if cx.cols >= 85 then
			add(bar(dock))
			dock = {}
		end
	end
	local width = if s.page == "home" or s.page == "review" then "112ch" else "88ch"
	return { main = region(rows, width), dock = if #dock > 0 then region({ bar(dock) }, width) else nil }
end
return view
