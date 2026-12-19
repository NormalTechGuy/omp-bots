-- The wire format is shared with the shell. Keep overrides separate from the
-- displayed defaults: visiting a page must never pin today's default in config.
local settings = {}
local function trim(str) return str:match("^%s*(.-)%s*$") end
local function keys(t)
	local out = {}
	for k in t do table.insert(out, k) end
	table.sort(out)
	return out
end
local function count(t, noun)
	local n = #keys(t)
	return n .. " " .. noun .. (if n == 1 then "" else "s")
end
local function effective(t, k, fallback)
	if t[k] == nil then return fallback end
	return t[k]
end
local function status(b) return if b then "On" else "Off" end
local function display(value, unit)
	if type(value) == "boolean" then return status(value) end
	if type(value) == "number" then
		if value == 1 and unit ~= "ms" then unit = unit:gsub("s$", "") end
		return value .. " " .. unit
	end
	return value or "Installed model"
end
local function lines(text)
	local values = {}
	for line in text:gmatch("[^\r\n]+") do
		if trim(line) ~= "" then table.insert(values, trim(line)) end
	end
	return if #values > 0 then values else nil
end

local info = {
	brain = {
		{ "temporal", "Date-aware search", "Match phrases like “last week” to calendar dates." },
		{ "rerank", "Local reranking", "Reorder explicit searches using the installed model." },
		{ "embedModel", "Embedding model", "Local model ID. Clear to use keyword and link search only." },
		{ "recallBytes", "Recall per message", "bytes" },
		{ "rulesBytes", "Project rules budget", "bytes" },
	},
	observer = {
		{ "enabled", "Take notes", "Uses a separate model call after the conversation goes idle." },
		{ "model", "Note-taking model", "Enter a provider/model or a role such as @smol." },
		{ "idleMinutes", "Idle time", "minutes" },
		{ "minNewTokens", "Minimum new activity", "tokens" },
		{ "autoCommit", "Commit notes to Git", "Applies to the ordinary Markdown library." },
	},
	context = {
		{ "enabled", "Trim older tool output", "Shorten the model’s view without deleting history." },
		{ "fold", "Use notes for compaction", "Replace the standard summary with library notes." },
		{ "keepTurns", "Recent turns to keep", "turns" },
		{ "keepTailTokens", "Recent text to keep", "tokens" },
		{ "batchTokens", "Trim after", "tokens" },
		{ "cacheTtlMinutes", "Prompt cache lifetime", "minutes" },
		{ "minMaskChars", "Minimum output to trim", "characters" },
		{ "argMaxChars", "Tool argument limit", "characters" },
		{ "charsPerToken", "Token estimate", "characters per token" },
	},
	rerank = {
		{ "candidates", "Results to reorder", "results", 1, 100 },
		{ "timeoutMs", "Time limit", "ms", 100, 60000 },
		{ "coldTimeoutMs", "Startup time limit", "ms", 100, 120000 },
		{ "idleMinutes", "Stop when idle", "minutes", 0.1, 1440 },
		{ "threads", "CPU threads", "threads", 1, 64 },
		{ "maxTokens", "Query and result limit", "tokens", 16, 8192 },
		{ "modelDir", "Model folder", "Only override for a model you have verified." },
	},
}

local function preferences(form, page, values, defaults, commit)
	local rows = {}
	for _, spec in info[page] do
		local key, label, hint, min, max = unpack(spec)
		local default = defaults[key]
		local value = effective(values, key, default)
		local row = { label = label, hint = hint, reset = values[key] ~= nil, default = display(default, hint) }
		if type(default) == "boolean" then
			row.on = not not value
		elseif type(default) == "number" then
			row.value, row.summary = tostring(value), display(value, hint)
			row.hint = if max then "Range: " .. min .. " to " .. max .. " " .. hint else "Enter a value in " .. hint .. "."
		else
			row.value = value or ""
			row.browse = key == "model"
			if key == "embedModel" and value == false then row.summary = "Keyword and link search only" end
		end
		row.apply = function(input)
			local nextValue = input
			if type(input) == "string" then
				input = trim(input)
				if input == row.value then return end
				if input == "" then
					nextValue = if key == "embedModel" then false else nil
				elseif type(default) == "number" then
					local n = tonumber(input)
					if not n or n ~= n or n == math.huge or n < (min or 0) or (max and n > max) or (key == "charsPerToken" and n == 0) then
						return if max then "Enter a number from " .. min .. " to " .. max .. "." else "Enter a " .. (if key == "charsPerToken" then "positive" else "non-negative") .. " number."
					end
					if max and key ~= "idleMinutes" and n % 1 ~= 0 then return "Enter a whole number." end
					nextValue = n
				else nextValue = input end
			end
			if key == "rerank" then
				-- An off/on round trip in the draft must not destroy custom tuning.
				if type(value) == "table" and nextValue == false then form.tuning = value end
				if nextValue == true and form.tuning then nextValue = form.tuning end
				if nextValue == nil then form.tuning = nil end
			end
			values[key] = nextValue
			commit()
		end
		table.insert(rows, row)
		if key == "rerank" and row.on then
			table.insert(rows, { label = "Reranker settings", summary = "Results, time limits and model folder", target = "rerank" })
		end
	end
	return rows
end

local empty = {
	name = "Required", id = "Required", instructions = "No additional instructions", soul = "No private instructions",
	model = "Profile default", thinking = "Profile default", workers = "Profile default", include = "Profile default",
	servers = "Profile discovery", tools = "Choose allowed tools", keys = "No shortcut", cwd = "Dedicated workspace",
}
local descriptions = {
	conversation = "No model tools", ["read-only"] = "Read files and search memory", assisted = "Ask before each tool call",
	autonomous = "Use OMP’s native tools", custom = "Allow only the tools listed below",
}
local groupIcons = { Identity = "user", Models = "sparkle", Permissions = "shield", Integrations = "plug", Workspace = "folder", ["Memory and context"] = "brain" }
local collectionNames = { roles = "worker role", projects = "project", env = "variable" }
local function store(f, data)
	f.value = if next(data) == nil then "" else tern.json.encode(data)
end

local reserved = { default = true, backups = true, ["bot-manager-panel"] = true, con = true, prn = true, aux = true, nul = true }
local function unavailable(form, id)
	return form.taken[id] or reserved[id] or id:match("^com%d$") or id:match("^lpt%d$")
end

local function suggest(form, name)
	local base = name:lower():gsub("[^a-z0-9]+", "-"):gsub("^[^a-z]+", ""):sub(1, 64):gsub("%-+$", "")
	if base == "" then return "" end
	local id, n = base, 2
	while unavailable(form, id) do
		local suffix = "-" .. n
		id = base:sub(1, 64 - #suffix) .. suffix
		n += 1
	end
	return id
end

local function idError(form, id)
	if #id > 64 or not id:match("^[a-z][a-z0-9%-]*$") then
		return "Start with a lowercase letter. Use lowercase letters, digits or hyphens (64 max)."
	end
	if form.taken[id] then return "That ID is already in use. Choose another." end
	if unavailable(form, id) then return "That ID is reserved. Choose another." end
end

function settings.new(draft, list)
	local form = { draft = draft, groups = {}, fields = {}, data = {}, initial = {}, originals = {}, existing = {}, taken = {} }
	local last
	for _, f in draft.fields do
		if last ~= f.group then
			last = f.group
			table.insert(form.groups, { name = last, icon = groupIcons[last] })
		end
		if f.kind == "json" then
			form.data[f.key] = if f.value == "" then {} else tern.json.decode(f.value)
			store(f, form.data[f.key])
		end
		form.fields[f.key], form.initial[f.key] = f, f.value
		if f.key == "env" then for _, key in f.existingKeys do form.existing[key] = true end end
	end
	local id = form.fields.id
	if not id.readonly then
		for _, item in (if draft.mode == "template" then list.templates else list.bots) do form.taken[item.id] = true end
		form.autoId = id.value == ""
		if id.value == "" or unavailable(form, id.value) then
			id.value = suggest(form, if id.value == "" then form.fields.name.value else id.value)
			form.initial.id = id.value
		end
	end
	return form
end

function settings.problem(form)
	local f = form.fields
	if trim(f.name.value) == "" then return "Identity", "Enter a " .. f.name.label:lower() .. " before saving." end
	if not f.id.readonly then
		local err = idError(form, f.id.value)
		if err then return "Identity", f.id.label .. ": " .. err end
	end
	if f.preset.value == "custom" and not f.tools.value:match("[^,%s]") then
		return "Permissions", "Choose at least one custom tool or use Conversation."
	end
end

local projectFields = {
	{ "path", "Working folder", "Absolute host path or ~/Projects/book" },
	{ "gitlab", "GitLab project", "Optional namespace/project" },
	{ "rules", "Rule files", "One relative path per line. Loaded at the start of a session.", true },
	{ "docs", "Searchable documents", "One glob per line, such as docs/**/*.md", true },
}

local function preferenceChanges(add, section, before, after, defaults, label)
	for _, spec in info[section] do
		local key, field, unit = unpack(spec)
		local old, new = before[key], after[key]
		if key == "rerank" then
			if type(old) == "table" then old = true end
			if type(new) == "table" then new = true end
		end
		if old == new then continue end
		local function describe(value)
			if value == nil then return "Default: " .. display(defaults[key], unit) end
			if key == "embedModel" and value == false then return "Keyword and link search only" end
			return display(value, unit)
		end
		add(label .. " · " .. field, describe(old), describe(new))
	end
end

local function collectionChanges(add, section, before, after)
	local names = table.clone(before)
	for name in after do names[name] = true end
	for _, name in keys(names) do
		local old, new = before[name], after[name]
		if section == "roles" then
			if old ~= new then add("Worker model · " .. name, old or "Profile default", new or "Profile default") end
			continue
		end
		for _, spec in projectFields do
			local key, label, _, list = unpack(spec)
			local a, b = old and old[key], new and new[key]
			if list then
				if a then a = table.concat(a, "\n") end
				if b then b = table.concat(b, "\n") end
			end
			if a ~= b then
				local function describe(value)
					if not value or value == "" then return "None" end
					return if list then value:gsub("\n", ", ") else value
				end
				add("Project " .. name .. " · " .. label, if old then describe(a) else "Not set",
					if new then describe(b) else "Project removed")
			end
		end
	end
end

local function plainValue(f, value)
	if value == "" then
		if f.key == "name" or f.key == "id" then return "Not set" end
		if f.key == "label" then return "Bot name" end
		if f.key == "defaultProject" then return "Automatic" end
		if f.key == "tools" then return "None" end
		return empty[f.key] or "Not set"
	end
	if f.kind == "choice" then
		if value == "inherit" then return "Profile default" end
		return value:sub(1, 1):upper() .. value:sub(2)
	end
	return value
end

function settings.changes(form)
	local changes = {}
	local function add(label, before, after)
		table.insert(changes, { label = label, before = before, after = after })
	end
	for _, f in form.draft.fields do
		local key = f.key
		local initial = form.initial[key]
		if initial == f.value then continue end
		if key == "soul" then
			add(f.label, if initial == "" then "Not set" else "Set (hidden)",
				if f.value == "" then "Removed" elseif initial == "" then "Set (hidden)" else "Replaced (hidden)")
		elseif key == "env" then
			-- The draft only carries pending operations. Keep both names and values out of the review.
			local added, replaced, removed = 0, 0, 0
			for name, value in form.data.env do
				if value == tern.json.null then removed += 1
				elseif form.existing[name] then replaced += 1
				else added += 1 end
			end
			local actions = {}
			if added > 0 then table.insert(actions, added .. " added") end
			if replaced > 0 then table.insert(actions, replaced .. " replaced") end
			if removed > 0 then table.insert(actions, removed .. " removed") end
			add(f.label, count(form.existing, "variable"), table.concat(actions, ", "))
		elseif f.kind ~= "json" then
			add(f.label, plainValue(f, initial), plainValue(f, f.value))
		else
			-- Decode the untouched snapshot only when this section first changes.
			if not form.originals[key] then form.originals[key] = if initial == "" then {} else tern.json.decode(initial) end
			local before, after = form.originals[key], form.data[key]
			if info[key] then
				preferenceChanges(add, key, before, after, f.defaults, f.label)
				if key == "brain" and (type(before.rerank) == "table" or type(after.rerank) == "table") then
					preferenceChanges(add, "rerank", if type(before.rerank) == "table" then before.rerank else {},
						if type(after.rerank) == "table" then after.rerank else {}, f.rerankDefaults, "Reranker")
				end
			elseif key == "roles" or key == "projects" then
				collectionChanges(add, key, before, after)
			end
		end
	end
	return changes
end

local function projectRows(form, name)
	local projects = form.data.projects
	local p = projects[name] or {}
	local rows = {}
	for _, spec in projectFields do
		local key, label, hint, list = unpack(spec)
		local value = if list then table.concat(p[key] or {}, "\n") else p[key] or ""
		table.insert(rows, { label = label, value = value, multiline = list, hint = hint,
			summary = if value == "" then (if key == "path" then "Required" else "Optional") else value,
			apply = function(input)
				local text = trim(input)
				if key == "path" and not (text:match("^/") or text:match("^~/")) then return "Use an absolute path or ~/folder on the host." end
				p[key] = if list then lines(text) elseif text == "" then nil else text
				projects[name] = p
				store(form.fields.projects, projects)
			end })
	end
	return rows
end

local function collection(form, key)
	local f, data = form.fields[key], form.data[key]
	local rows, all = {}, table.clone(data)
	if key == "env" then for k in form.existing do if all[k] == nil then all[k] = true end end end
	for _, name in keys(all) do
		local row = { label = name }
		if key == "projects" then
			row.project, row.summary = name, data[name].path
		elseif key == "env" then
			row.summary = if data[name] == tern.json.null then "Will remove" elseif data[name] ~= nil then "Will set on save" else "Value hidden"
		else row.summary = data[name] end
		row.remove = function()
			if key == "projects" and form.fields.defaultProject.value == name then form.fields.defaultProject.value = "" end
			data[name] = if key == "env" and form.existing[name] and data[name] ~= tern.json.null then tern.json.null else nil
			store(f, data)
		end
		row.undo = key == "env" and data[name] == tern.json.null
		if key ~= "projects" then row.editKey = name end
		table.insert(rows, row)
	end
	return rows
end

function settings.entry(form, section, name)
	local data, f = form.data[section], form.fields[section]
	if not name then
		return { label = ({ projects = "Project ID", env = "Variable name", roles = "Worker role" })[section], value = "",
			hint = ({ projects = "A short name, such as studio", env = "For example, EDITOR", roles = "For example, task or review" })[section],
			apply = function(input)
				local id = trim(input)
				if id == "" then return "Enter a name." end
				if data[id] ~= nil or (section == "env" and form.existing[id]) then return "That name already exists. Edit its row instead." end
				if section == "projects" and not id:match("^[%w][%w._%-]*$") then return "Start with a letter or number. Use only letters, numbers, dots, hyphens and underscores." end
				if section == "env" and not id:match("^[%a_][%w_]*$") then return "Use letters, numbers and underscores. Start with a letter or underscore." end
				if section == "env" and (id:match("^OMP_BOTS_") or id:match("^PI_") or id == "OMP_PROFILE" or id == "HOME" or id == "BUN_BE_BUN") then
					return "That variable is reserved. Choose another name."
				end
				return nil, id
			end }
	end
	if section == "projects" then return projectRows(form, name)[1] end
	local env = section == "env"
	return { label = name, value = if env then "" else data[name] or "", secret = env, browse = not env,
		hint = if not env then "Choose a model or enter a provider/model for this worker role."
			elseif form.existing[name] or data[name] ~= nil then "Enter a replacement value. Cancel to keep the hidden value."
			else "Enter the value for this variable.",
		apply = function(input)
			if not env and trim(input) == "" then return "Enter a model ID." end
			data[name] = if env then input else trim(input)
			store(f, data)
		end }
end

function settings.rows(form)
	local fields, data, section = form.fields, form.data, form.section
	if form.project then return projectRows(form, form.project) end
	if section == "rerank" then
		local opts = if type(data.brain.rerank) == "table" then data.brain.rerank else {}
		return preferences(form, section, opts, fields.brain.rerankDefaults, function()
			data.brain.rerank = if next(opts) then opts else true
			store(fields.brain, data.brain)
		end)
	end
	if section and info[section] then
		return preferences(form, section, data[section], fields[section].defaults, function() store(fields[section], data[section]) end)
	end
	if section then return collection(form, section) end
	local rows = {}
	for _, f in form.draft.fields do
		local key, value = f.key, f.value
		if f.group ~= form.group or (key == "tools" and fields.preset.value ~= "custom") then continue end
		local row = { label = f.label, key = key, readonly = f.readonly, value = value, hint = f.hint, multiline = f.kind == "multiline", options = f.options }
		if f.kind == "json" then
			row.target, row.hint, row.value = key, nil, nil
			local t = data[key]
			if f.defaults then
				local enabled = effective(t, "enabled", f.defaults.enabled)
				row.summary = if key == "brain" then (if t.embedModel == false then "Keyword and link search" else "Local embeddings") else status(enabled)
				row.summary ..= " · " .. (if next(t) then count(t, "override") else "Defaults")
			elseif key == "env" then row.summary = if next(t) then count(t, "change") else count(form.existing, "variable")
			else row.summary = count(t, collectionNames[key]) end
		else
			row.summary = if value ~= "" then value else empty[key] or "Optional"
			if key == "preset" then row.summary = descriptions[value] end
			if key == "soul" and value ~= "" then row.summary = "Private instructions set" end
			if key == "label" and value == "" then row.summary = if fields.name.value == "" then "Bot name" else fields.name.value .. " · Default" end
			if key == "cwd" and next(data.projects) then row.summary = "Uses the selected project folder" end
			if key == "defaultProject" then
				local ids = keys(data.projects)
				if #ids == 0 then continue end
				row.summary = "Until you switch projects"
				row.fallback = ids[1] .. " · Default"
				table.insert(ids, 1, "")
				row.options = ids
			end
			if key == "model" then row.browse = true end
			if key == "linkModels" then
				-- The shell uses a choice; Tern's switch sends a boolean, not an option index.
				row.options, row.on, row.summary = nil, value == "on", "Shares custom providers and their credentials. Trusted bots only."
			end
			row.apply = function(input)
				if type(input) == "string" and not row.multiline then input = trim(input) end
				if key == "name" then
					if input == "" then return "Enter a " .. f.label:lower() .. "." end
					if form.autoId then fields.id.value = suggest(form, input) end
				elseif key == "id" then
					local err = idError(form, input)
					if err then return err end
					form.autoId = false
				elseif key == "cwd" and input ~= "" and not (input:match("^/") or input:match("^~/")) then
					return "Use an absolute path or ~/folder on the host."
				elseif key == "workers" and input ~= "" and (not input:match("^%d+$") or tonumber(input) < 1) then
					return "Enter a positive whole number or leave blank to inherit."
				end
				f.value = if type(input) == "boolean" then (if input then "on" else "off") else input
			end
		end
		table.insert(rows, row)
	end
	return rows
end

settings.collections = collectionNames
return settings
