-- The session host owns all reads and writes. Keep unsaved text in this pane's
-- memory, not in pane snapshots, plugin KV, launch arguments or a phone package.
local settings = require("./settings")
local view = require("./manager-ui")
local launcher = (tern.getenv("HOME") or "") .. "/.local/bin/omp-bots"
local modes = { new = true, edit = true, duplicate = true, template = true, fromTemplate = true }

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
			s.form, s.messages, s.text, s.bot = nil, nil, nil, nil
			s.page = "home"
			call(s, cx, { op = "list" })
		elseif result.models then
			s.models, s.page, s.manual = result.models, "models", s.text
			edit(s, cx, "")
		elseif result.question then
			table.insert(s.messages, { role = "assistant", text = result.question })
			s.question = result.question
			edit(s, cx, "")
		elseif result.draft then
			s.form = settings.new(result.draft)
			s.form.group = "Identity"
			s.page, s.text, s.messages = "review", nil, nil
		else
			s.list, s.page, s.menu = result, "home", nil
		end
		cx:render()
	end)
	if not ok then s.busy, s.error = nil, tostring(err) end
end

local function showEditor(s, cx, row)
	s.editor, s.page = row, "field"
	edit(s, cx, row.value)
end

local function apply(s, cx, value)
	local err, name = s.editor.apply(value)
	if err then s.error = err; return end
	local form = s.form
	if name then
		local entry = settings.entry(form, form.section, name)
		if form.section == "projects" then entry.projectName = name end
		showEditor(s, cx, entry)
		return
	end
	if s.editor.projectName then form.project = s.editor.projectName end
	s.page, s.editor, s.text = "review", nil, nil
end

local function action(s, act, value, cx)
	s.notice, s.error = nil, nil
	local i = tonumber(value or "")
	if act == "home" or (act == "menuBack" and not s.menu.back) then
		s.form, s.editor, s.text, s.messages, s.bot, s.shortcut = nil, nil, nil, nil, nil, nil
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
	elseif act == "restore" then
		s.bot, s.page = s.list.bots[i], act
	elseif act == "confirm" then
		call(s, cx, { op = s.page, id = s.bot.id, revision = s.list.revision })
	elseif modes[act] then
		local source
		if act == "edit" then s.bot = s.list.bots[i]; source = s.bot.id
		elseif act == "fromTemplate" then source = s.list.templates[i].id
		elseif i then source = s.list.bots[i].id
		elseif act ~= "new" then source = s.bot.id end
		call(s, cx, { op = "draft", mode = act, source = source })
	elseif act == "ai" then
		s.page, s.messages = "interview", {}
		s.question = "What should your bot do? The host's default OMP model receives the interview. Leave out secrets."
		edit(s, cx, "")
	elseif act == "browse" then
		local draft = s.form.draft
		local link = s.form.fields.linkModels
		call(s, cx, { op = "models", source = if draft.mode == "edit" then draft.source else nil, linkModels = link and link.value == "on" })
	elseif act == "modelBack" then
		s.page, s.models = "field", nil
		edit(s, cx, s.manual)
		s.manual = nil
	elseif act == "model" then
		apply(s, cx, s.models[i])
		s.models, s.manual = nil, nil
	elseif act == "group" then
		s.form.group, s.form.section, s.form.project = s.form.groups[i].name, nil, nil
	elseif act == "up" then
		local form = s.form
		if form.project then form.project = nil
		elseif form.section == "rerank" then form.section = "brain"
		else form.section = nil end
	elseif act == "add" then
		local r = settings.entry(s.form, s.form.section)
		r.nextStep = true
		showEditor(s, cx, r)
	elseif act == "field" or act == "remove" or act == "reset" then
		local form = s.form
		local row = settings.rows(form)[i]
		if act == "remove" then row.remove()
		elseif act == "reset" then row.apply(nil)
		elseif row.target then form.section = row.target
		elseif row.project then form.project = row.project
		elseif row.editKey then showEditor(s, cx, settings.entry(form, form.section, row.editKey))
		else showEditor(s, cx, row) end
	elseif act == "apply" and s.page == "interview" then
		if not s.text:match("%S") then s.error = "Enter an answer first."; return end
		local messages = s.messages
		if #messages > 0 and messages[#messages].role == "user" then table.remove(messages) end
		table.insert(messages, { role = "user", text = s.text })
		call(s, cx, { op = "ai", messages = messages })
	elseif act == "apply" or act == "inherit" then apply(s, cx, if act == "inherit" then "" else s.text)
	elseif act == "cancelField" then s.page, s.text, s.editor = "review", nil, nil
	elseif act == "save" then call(s, cx, { op = "save", draft = s.form.draft })
	elseif act == "leave" then
		if #settings.changes(s.form) > 0 then s.page = "discard" else action(s, "home", nil, cx) end
	elseif act == "botMenu" then
		if #settings.changes(s.form) > 0 then s.error = "Save or discard your edits before managing this bot." else s.page = "bot" end
	elseif act == "check" then
		local f = s.form.fields
		if not f.name.value:match("%S") or not f.id.value:match("%S") then
			action(s, "group", "1", cx)
			s.error = "Enter a name and ID before saving."
		else s.page = "check" end
	elseif act == "newBot" or act == "archived" or act == "archive" or act == "review" then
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
		elseif ev.ev == "change" and s.page == "menu" then
			local item = s.menu.items[tonumber(ev.id:match("menuChoice(%d+)$"))]
			if item and item.choice then call(s, cx, { op = "menu", action = item.choice.options[tonumber(ev.value)].action }) end
		elseif ev.ev == "change" and s.page == "review" then
			s.error = nil
			if ev.id:match("sections$") then
				action(s, "group", ev.value:match("%d+$"), cx)
			else
				local i = tonumber(ev.id:match("setting(%d+)$"))
				local r = settings.rows(s.form)[i]
				if r then s.error = r.apply(if r.options then r.options[tonumber(ev.value)] else ev.value) end
			end
		elseif ev.ev == "select" and s.page == "models" then action(s, "model", ev.item:match("%d+$"), cx)
		elseif s.text and ev.id == "main.entry" then
			if ev.ev == "focus" then cx:frame({ { "focus", ev.id } })
			elseif ev.ev == "edit" then
				local _, len = offset(s.text)
				if len == ev.len then splice(s, ev.from, ev.to, ev.text, ev.cursor) end
			end
		end
	end,
	key = function(s, key, cx)
		if s.busy then return false end
		if key.name == "escape" then
			local back = { menu = "menuBack", field = "cancelField", models = "modelBack", interview = "newBot", newBot = "home",
				check = "review", discard = "review", bot = "review", archived = "home", archive = "botMenu", restore = "archived" }
			local cmd = if s.page == "review" then (if s.form.section then "up" else "leave") else back[s.page]
			if not cmd then return false end
			action(s, cmd, nil, cx)
			return true
		end
		if s.page == "review" and key.name == "tab" then
			local form = s.form
			for i, g in form.groups do
				if g.name == form.group then action(s, "group", tostring((i - 1 + (if key.shift then -1 else 1)) % #form.groups + 1), cx); break end
			end
			return true
		end
		if not s.text then return false end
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
		elseif name == "enter" then
			if s.page == "models" then
				for j, model in s.models do
					if model:lower():find(s.text:lower(), 1, true) then action(s, "model", tostring(j), cx); break end
				end
			elseif s.page == "menu" and (key.ctrl or not s.menu.input.multiline) then action(s, "menuApply", nil, cx)
			elseif key.ctrl or (s.page == "field" and not s.editor.multiline) then action(s, "apply", nil, cx)
			else splice(s, pos, pos, "\n") end
		elseif key.text and key.text ~= "" and not key.ctrl and not key.meta then splice(s, pos, pos, key.text)
		else return false end
		return true
	end,
})
