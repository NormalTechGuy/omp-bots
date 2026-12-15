-- The session host owns all reads and writes. Keep unsaved text in this pane's
-- memory, not in pane snapshots, plugin KV, launch arguments or a phone package.
local ui = tern.ui
local launcher = (tern.getenv("HOME") or "") .. "/.local/bin/omp-bots"
local modes = { new = "New bot", edit = "Edit bot", duplicate = "Duplicate bot", template = "Save as template", fromTemplate = "From template" }

-- Tern's editor offsets count UTF-16 units; Luau strings are byte indexed.
local function offset(text, target)
	local n = 0
	for i, point in utf8.codes(text) do
		local nextUnit = n + (if point > 65535 then 2 else 1)
		if target and nextUnit > target then return i, n end
		n = nextUnit
	end
	return #text + 1, n
end

local function edit(s, cx, text)
	s.text = text
	local _, cursor = offset(text)
	s.cursor = cursor
	cx:frame({ { "focus", "main.entry" } })
end

local function splice(s, first, last, insert, cursor)
	local i, start = offset(s.text, first)
	local j = offset(s.text, last)
	local _, length = offset(insert)
	s.text = s.text:sub(1, i - 1) .. insert .. s.text:sub(j)
	s.cursor = cursor or start + length
end

local function call(s, cx, req)
	s.busy = if req.op == "ai" then "Drafting with OMP…" else "Contacting host…"
	s.error = nil
	local ok, err = pcall(tern.process.run, { launcher, "manager-api" }, {
		stdin = tern.json.encode(req), timeout_ms = if req.op == "ai" then 100000 else 15000,
	}, function(r)
		s.busy = nil
		local decoded, result = pcall(tern.json.decode, r.stdout)
		if not decoded or type(result) ~= "table" then
			s.error = if r.timed_out then "Host timed out. Refresh before trying again." else "Could not read host response. Check the omp-bots installation."
		elseif result.error then
			s.error = result.error
		elseif result.menu then
			local menu = result.menu
			s.text = nil
			if menu.launch then
				local target = menu.launch
				local owner = if target.running then target.pane or "busy" else "start"
				cx:open("omp-bots://launch/" .. target.agent .. "/" .. target.id .. "/" .. owner, { window = s.window })
				if s.shortcut then cx:exit(0); return end
				if s.page == "menu" then
					call(s, cx, { op = "menu", action = { page = "sessions", agent = target.agent } })
				end
			else
				s.menu, s.page = menu, "menu"
				if menu.input then edit(s, cx, menu.input.value) end
			end
		elseif result.saved then
			s.notice = "Saved " .. result.saved .. "."
			s.draft, s.messages, s.text, s.bot = nil, nil, nil, nil
			s.page = "home"
			call(s, cx, { op = "list" })
		elseif result.models then
			s.models, s.page = result.models, "models"
		elseif result.question then
			table.insert(s.messages, { role = "assistant", text = result.question })
			s.question = result.question
			edit(s, cx, "")
		elseif result.draft then
			s.draft, s.page, s.group, s.text, s.messages = result.draft, "review", nil, nil, nil
		else
			s.list, s.page, s.menu = result, "home", nil
		end
		cx:render()
	end)
	if not ok then s.busy, s.error = nil, tostring(err) end
end

local function button(label, command, primary)
	return ui.button(label, { variant = if primary then "primary" else "default", actions = { click = command } })
end
local function muted(text)
	return ui.text({ ui.span(text, "muted") })
end
local function view(s, cx)
	local rows, dock = {}, {}
	local function add(node) table.insert(rows, node) end
	if s.busy then return { main = ui.col({ ui.text(s.busy) }) } end
	if s.error then add(ui.text({ ui.span(s.error, "error") })) end
	if s.page == "home" then
		local heading = ui.text({ ui.span("Bot Manager", "title") })
		if cx.cols < 52 then
			add(heading)
			add(ui.row({ button("New bot", "newBot", true), button("Refresh", "home") }))
		else
			add(ui.row({ heading, ui.node("row", { grow = 1 }), button("Refresh", "home"), button("New bot", "newBot", true) }))
		end
		if s.notice then add(ui.text({ ui.span(s.notice, "success") })) end
		add(button("Shared spaces", "spaces"))
		add(ui.rule("On this host"))
		local archived, count = 0, 0
		for i, bot in s.list.bots do
			if bot.archived then archived += 1 else
				count += 1
				local name = ui.text({ ui.span(bot.name, "strong"), ui.span("  " .. bot.id, "muted") })
				local open, sessions, settings = button("Open", "open=" .. i), button("Sessions", "sessions=" .. i), button("Settings", "bot=" .. i)
				local colleagues = button("Colleagues", "colleagues=" .. i)
				if cx.cols < 76 then
					add(name)
					add(ui.row({ open, sessions }))
					add(ui.row({ colleagues, settings }))
				else
					add(ui.row({ name, ui.node("row", { grow = 1 }), open, sessions, colleagues, settings }))
				end
			end
		end
		if count == 0 then add(muted("Create a bot for any kind of work. No project required.")) end
		if archived > 0 then add(button("Archived bots (" .. archived .. ")", "archived")) end
	elseif s.page == "menu" then
		local menu = s.menu
		add(ui.text({ ui.span(menu.title, "title") }))
		if menu.detail then add(ui.text(menu.detail)) end
		for i, item in menu.items do
			local label = item.label
			if utf8.len(label) > math.max(12, cx.cols - 8) then
				add(ui.text(label))
				label = "Select " .. i
			end
			add(button(label, "menuItem=" .. i))
			if item.detail then add(muted(item.detail)) end
		end
		if menu.input then
			add(ui.text(menu.input.label))
			add(ui.node(if menu.input.multiline then "editor" else "input", { key = "entry", text = s.text, cursor = s.cursor, maxLines = 12, placeholder = "Type here" }))
			dock = { button("Cancel", "menuBack"), button("Continue", "menuApply", true) }
		else
			dock = { button("Back", "menuBack") }
			if menu.back then table.insert(dock, button("Bots", "home")) end
		end
	elseif s.page == "newBot" then
		add(ui.rule("Create a bot"))
		add(button("AI interview", "ai", true))
		add(muted("Describe a role. Review the generated personality before saving."))
		add(button("Manual setup", "new"))
		if #s.list.templates > 0 then add(ui.rule("From template")) end
		for i, item in s.list.templates do add(button(item.name .. " · " .. item.id, "fromTemplate=" .. i)) end
		local heading = false
		for i, b in s.list.bots do
			if not b.archived then
				if not heading then add(ui.rule("Duplicate a bot")); heading = true end
				add(button(b.name .. " · " .. b.id, "duplicate=" .. i))
			end
		end
		dock = { button("Back", "home") }
	elseif s.page == "bot" then
		add(ui.rule(s.bot.name))
		add(button("Edit settings", "edit", true))
		add(button("Duplicate", "duplicate"))
		add(button("Save as template", "template"))
		add(muted("Copies omit private SOUL, environment, history and workspace."))
		add(button("Archive bot", "archive"))
		dock = { button("Back", "home") }
	elseif s.page == "archived" then
		add(ui.rule("Archived bots"))
		for i, b in s.list.bots do if b.archived then add(button("Restore " .. b.name .. " · " .. b.id, "restore=" .. i)) end end
		dock = { button("Back", "home") }
	elseif s.page == "archive" or s.page == "restore" then
		local label = if s.page == "archive" then "Archive" else "Restore"
		add(ui.rule(label .. " " .. s.bot.name .. "?"))
		add(muted("Conversations and memory stay intact. Running sessions are not interrupted."))
		dock = { button("Cancel", "home"), button(label, "confirm", true) }
	elseif s.page == "review" then
		add(ui.text({ ui.span(modes[s.draft.mode], "title") }))
		if not s.group and s.draft.fields[2].value == "" then add(muted("Start with Identity. Choose a unique ID and edit any section before saving.")) end
		if s.group then
			add(ui.text(s.group))
			for i, f in s.draft.fields do
				if f.group ~= s.group then continue end
				add(if f.readonly then ui.text(f.label) else button(f.label, "field=" .. i))
				add(muted(if f.value == "" then "Not set" elseif f.key == "env" then "Pending changes" else f.value))
			end
			dock = { button("Back to review", "review", true) }
		else
			local group
			for i, f in s.draft.fields do
				if group ~= f.group then group = f.group; add(button(group, "group=" .. i)) end
				if f.value ~= "" then add(muted(f.label .. ": " .. (if f.key == "env" then "Pending changes" else f.value))) end
			end
			dock = { button("Discard", "discard"), button("Review save", "check", true) }
		end
	elseif s.page == "models" then
		add(ui.rule("Host models"))
		if #s.models == 0 then add(muted("No models found. Enter a provider/model ID instead.")) end
		for i, model in s.models do add(button(model, "model=" .. i)) end
		dock = { button("Back", "field=" .. s.index) }
	elseif s.page == "field" or s.page == "interview" then
		local f = if s.page == "field" then s.draft.fields[s.index] else nil
		add(ui.rule(if f then f.label else "AI interview"))
		if not f then add(ui.text(s.question)) elseif f.hint then add(muted(f.hint)) end
		if f and f.key == "model" then add(button("Browse models", "browse")) end
		if f and f.options then
			for i, value in f.options do add(button(if value == "" then "Profile default" else value, "choice=" .. i, value == f.value)) end
		else
			add(ui.node(if f and f.kind == "text" then "input" else "editor", { key = "entry", text = s.text, cursor = s.cursor, maxLines = 12, placeholder = "Type here" }))
		end
		dock = { button("Cancel", if f then "cancelField" else "newBot") }
		if not f or not f.options then table.insert(dock, button(if f then "Apply" else "Send", "apply", true)) end
	elseif s.page == "check" or s.page == "discard" then
		local save = s.page == "check"
		add(ui.rule(if save then "Save " .. s.draft.fields[1].value .. "?" else "Discard changes?"))
		add(muted(if save then "Save on the connected host. Changes apply on the next launch." else "This draft will be lost."))
		dock = { button("Back", "review"), button(if save then "Save" else "Discard", if save then "save" else "home", save) }
	end
	return { main = ui.col(rows), dock = ui.col({ ui.row(dock) }) }
end

local function action(s, act, value, cx)
	s.notice, s.error = nil, nil
	local i = tonumber(value or "")
	if act == "home" or (act == "menuBack" and not s.menu.back) then
		s.draft, s.text, s.messages, s.bot, s.shortcut = nil, nil, nil, nil, nil
		call(s, cx, { op = "list" })
	elseif act == "open" or act == "sessions" or act == "colleagues" then
		call(s, cx, { op = "menu", action = { page = if act == "open" then "resume" else act, agent = s.list.bots[i].id } })
	elseif act == "spaces" then
		call(s, cx, { op = "menu", action = { page = "spaces" } })
	elseif act == "menuItem" or act == "menuBack" then
		call(s, cx, { op = "menu", action = if i then s.menu.items[i].action else s.menu.back })
	elseif act == "menuApply" then
		local nextAction = table.clone(s.menu.input.action)
		nextAction.value = s.text
		call(s, cx, { op = "menu", action = nextAction })
	elseif act == "bot" or act == "restore" then
		s.bot, s.page = s.list.bots[i], act
	elseif act == "confirm" then
		call(s, cx, { op = s.page, id = s.bot.id, revision = s.list.revision })
	elseif modes[act] then
		local source
		if act == "fromTemplate" then source = s.list.templates[i].id
		elseif i then source = s.list.bots[i].id
		elseif act ~= "new" then source = s.bot.id end
		call(s, cx, { op = "draft", mode = act, source = source })
	elseif act == "ai" then
		s.page, s.messages = "interview", {}
		s.question = "What should your bot do? The host's default OMP model receives the interview. Leave out secrets."
		edit(s, cx, "")
	elseif act == "browse" then
		call(s, cx, { op = "models", source = if s.draft.mode == "edit" then s.draft.source else nil })
	elseif act == "model" then
		s.draft.fields[s.index].value = s.models[i]
		s.page, s.models, s.text = "review", nil, nil
	elseif act == "group" then s.group = s.draft.fields[i].group
	elseif act == "field" then
		local f = s.draft.fields[i]
		s.index, s.page = i, "field"
		if not f.options then edit(s, cx, f.value) end
	elseif act == "apply" and s.page == "interview" then
		if not s.text:match("%S") then s.error = "Enter an answer first."; return end
		local messages = s.messages
		if #messages > 0 and messages[#messages].role == "user" then table.remove(messages) end
		table.insert(messages, { role = "user", text = s.text })
		call(s, cx, { op = "ai", messages = messages })
	elseif act == "apply" or act == "choice" or act == "cancelField" then
		local f = s.draft.fields[s.index]
		if act ~= "cancelField" then f.value = if i then f.options[i] else s.text end
		if f.key == "name" and s.draft.fields[2].value == "" then
			s.draft.fields[2].value = f.value:lower():gsub("[^a-z0-9]+", "-"):gsub("^[^a-z]+", ""):gsub("%-+$", "")
		end
		s.text, s.page = nil, "review"
	elseif act == "save" then call(s, cx, { op = "save", draft = s.draft })
	elseif act == "review" then s.page, s.group = "review", nil
	elseif act == "newBot" or act == "archived" or act == "archive" or act == "check" or act == "discard" then
		s.page, s.text = act, nil
	end
end

tern.block.define("manager", {
	font = "sans", features = { "edit" },
	init = function(cx, args, saved)
		local s = { page = "home", list = { bots = {}, templates = {} } }
		if not saved and args and (args[1] == "resume" or args[1] == "newNow") and args[2] then
			s.shortcut = true
			call(s, cx, { op = "menu", action = { page = args[1], agent = args[2] } })
		else
			call(s, cx, { op = "list" })
		end
		return s
	end,
	save = function() return { initialized = true } end,
	view = view,
	event = function(s, ev, cx)
		if s.busy then return end
		s.window = ev.window
		if ev.ev == "action" then action(s, ev.act, ev.value, cx)
		elseif s.text and ev.id == "main.entry" then
			if ev.ev == "focus" then cx:frame({ { "focus", ev.id } })
			elseif ev.ev == "edit" then
				local _, len = offset(s.text)
				if len == ev.len then splice(s, ev.from, ev.to, ev.text, ev.cursor) end
			end
		end
	end,
	key = function(s, key, cx)
		if s.busy or not s.text then return false end
		local name, pos = key.name, s.cursor
		local i = offset(s.text, pos)
		local back = if pos > 0 then select(2, offset(s.text, pos - 1)) else 0
		local nextPos = if i > #s.text then pos else pos + (if utf8.codepoint(s.text, i) > 65535 then 2 else 1)
		if name == "left" then s.cursor = back
		elseif name == "right" then s.cursor = nextPos
		elseif name == "home" then s.cursor = 0
		elseif name == "end" then s.cursor = select(2, offset(s.text))
		elseif name == "backspace" then splice(s, back, pos, "")
		elseif name == "delete" then splice(s, pos, nextPos, "")
		elseif name == "escape" then action(s, if s.page == "menu" then "menuBack" elseif s.page == "field" then "cancelField" else "newBot", nil, cx)
		elseif name == "enter" then
			if s.page == "menu" and (key.ctrl or not s.menu.input.multiline) then action(s, "menuApply", nil, cx)
			elseif key.ctrl or (s.page == "field" and s.draft.fields[s.index].kind == "text") then action(s, "apply", nil, cx)
			else splice(s, pos, pos, "\n") end
		elseif key.text and key.text ~= "" and not key.ctrl and not key.meta then splice(s, pos, pos, key.text)
		else return false end
		return true
	end,
})
