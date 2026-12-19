-- omp-bots: one button, palette command and shortcut per persistent named
-- agent (the project manager by default).
--
-- Resolve the selected session on the host. A live owner carries a token
-- identifying its Tern pane even after /new, /resume or a fork. The launch
-- command's original session ID alone no longer identifies that pane.
--
-- Agents and projects come from ~/.config/omp-bots/config.json when this window
-- runs on the machine that hosts them. Elsewhere (the phone, a laptop attached
-- to the host) they come from `agents.luau` beside this file, which
-- `omp-bots tern-plugin DIR` writes into a copy of the plugin, else the `pm`
-- agent; the launcher on the host picks the project.

local HOME = tern.getenv("HOME") or ""
local CONFIG_PATH = tern.getenv("OMP_BOTS_CONFIG") or (tern.getenv("XDG_CONFIG_HOME") or (HOME .. "/.config")) .. "/omp-bots/config.json"
local STATE_ROOT = tern.getenv("OMP_BOTS_STATE_DIR") or ((tern.getenv("XDG_STATE_HOME") or (HOME .. "/.local/state")) .. "/omp-bots")
local LAUNCHER_LOCAL = HOME .. "/.local/bin/omp-bots"
-- Tern's login shell can start with a system-only PATH. Resolve on the
-- selected host, never against the phone's or another client machine's HOME.
local LAUNCHER_CMD = 'env PATH="$HOME/.local/bin:$PATH" OMP_BOTS_PANE='
local LAUNCH_GRACE_S = 20

-- `name` is what Tern shows for the agent (button, palette, toasts): its
-- `tern.label`, else its name. Two agents may share a name (an agent and its
-- trial successor), so the label keeps them apart.
type AgentCfg = {
	id: string,
	name: string,
	keys: { string }?,
	projects: { string },
	defaultProject: string?,
}

local function read_config(): any
	local okRead, text = pcall(tern.fs.read, CONFIG_PATH, 1048576)
	if not okRead then
		return nil
	end
	local okJson, cfg = pcall(tern.json.decode, text)
	return if okJson then cfg else nil
end

-- The agents listed in `agents.luau` (see the top of this file), or none.
local function packaged_agents(): { AgentCfg }
	local list: { AgentCfg } = {}
	local ok, mod = pcall(function()
		return require("./agents")
	end)
	if not ok or type(mod) ~= "table" then
		return list
	end
	for _, a in mod do
		if type(a) == "table" and type(a.id) == "string" and string.match(a.id, "^[a-z][a-z0-9%-]*$") then
			table.insert(list, {
				id = a.id,
				name = if type(a.name) == "string" then a.name else a.id,
				keys = a.keys,
				projects = if type(a.projects) == "table" then a.projects else {},
				defaultProject = a.defaultProject,
			})
		end
	end
	return list
end

local function load_agents(): { AgentCfg }
	local list: { AgentCfg } = {}
	local cfg = read_config()
	if cfg and type(cfg.agents) == "table" then
		for id, a in cfg.agents do
			if not a.archived and type(id) == "string" and string.match(id, "^[a-z][a-z0-9%-]*$") then
				local projects = {}
				for p, _ in (a.projects or {}) do
					table.insert(projects, p)
				end
				table.sort(projects)
				local t = a.tern or {}
				table.insert(list, {
					id = id,
					name = t.label or a.name or id,
					keys = t.keys,
					projects = projects,
					defaultProject = a.defaultProject,
				})
			end
		end
	end
	if not cfg then
		list = packaged_agents()
	end
	if not cfg and #list == 0 then
		list = { { id = "pm", name = "PM", keys = { "ctrl+alt+p" }, projects = {}, defaultProject = nil } }
	end
	table.sort(list, function(x, y)
		return x.id < y.id
	end)
	return list
end

local AGENTS = load_agents()

-- Whether this window's current session runs on this machine (then the
-- launcher, its state and config are readable here).
local function is_local(cx): boolean
	local ok, host = pcall(function()
		return cx.hosts:current()
	end)
	return not ok or host == nil or host.kind == "local"
end

local function can_run_processes(): boolean
	return tern.runtime == nil or tern.runtime.os ~= "ios"
end

local function current_project(cx, a: AgentCfg): string?
	if not is_local(cx) then
		return nil
	end
	local ok, text = pcall(tern.fs.read, STATE_ROOT .. "/" .. a.id .. "/current-project", 4096)
	if ok then
		local p = string.match(text, "^%s*([%w%._%-]+)")
		if p and table.find(a.projects, p) then
			return p
		end
	end
	return a.defaultProject or a.projects[1]
end

local function find_pane(cx, a: AgentCfg, token: string?): any
	if not token then return nil end
	local needle = "OMP_BOTS_PANE=" .. token .. " omp-bots run --agent " .. a.id .. " "
	for _, blk in cx.agents:list() do
		if type(blk.command) == "string" and blk.state ~= "exited" and string.find(blk.command, needle, 1, true) then
			return blk
		end
	end
	return nil
end

-- Shared across windows through the plugin's kv file, so two windows (or two
-- quick clicks) do not both open a pane before the first one appears.
local function starting(key: string): boolean
	local t = tern.kv.get(key)
	return type(t) == "number" and os.time() - t < LAUNCH_GRACE_S
end

local function reveal(cx, pane: number)
	local info = cx.session:pane(pane)
	if info and info.parked then
		local ok, err = cx.layout:unpark(pane)
		if not ok then
			cx:toast("error", "Could not bring the agent back from the deck", err)
			return
		end
	else
		local tab = if info then info.tab else nil
		if tab then
			for _, t in cx.session:tabs() do
				if t.id == tab and t.session ~= nil then
					local cur = cx.sessions:current()
					if cur == nil or cur.id ~= t.session then
						cx.sessions:switch(t.session)
					end
					break
				end
			end
		end
	end
	cx.layout:focus(pane)
end

-- Panes we opened recently, to report a launcher that exits at once.
local recentLaunch: { [number]: { name: string, at: number, key: string } } = {}
local state: { [string]: { status: string, project: string? } } = {}
local selected: { [string]: string } = {}

local function rescan(cx)
	for _, a in AGENTS do
		local p = current_project(cx, a)
		local blk = find_pane(cx, a, selected[a.id])
		local status = if blk then blk.state else "off"
		-- After reload there is no in-memory selection. Show aggregate activity,
		-- but never use this display fallback to choose which pane to focus.
		if not blk then
			local needle = "omp-bots run --agent " .. a.id .. " "
			for _, other in cx.agents:list() do
				if other.state ~= "exited" and type(other.command) == "string" and string.find(other.command .. " ", needle, 1, true) then
					status = other.state
					if status == "working" then break end
				end
			end
		end
		local prev = state[a.id]
		if prev == nil or prev.status ~= status or prev.project ~= p then
			state[a.id] = { status = status, project = p }
			tern.chrome.refresh()
		end
	end
end

local function open_session(cx, a: AgentCfg, sid: string, owner: string)
	if not sid:match("^[%w][%w%._%-]*$") or not a.id:match("^[a-z][a-z0-9%-]*$") then
		cx:toast("error", "Invalid session identifier")
		return
	end
	local key = "launching:" .. a.id .. ":" .. sid
	if owner ~= "start" then
		tern.kv.set(key, nil)
		local blk = find_pane(cx, a, owner)
		if blk then
			selected[a.id] = owner
			reveal(cx, blk.pane)
			rescan(cx)
		else
			cx:toast("info", a.name .. " is already open", "Session " .. sid .. " is running in another window or terminal.")
		end
		return
	end
	if starting(key) then
		cx:toast("info", a.name .. " is starting", "Its pane opens in a moment.")
		return
	end
	tern.kv.set(key, os.time())
	local token = tostring(os.time()) .. "-" .. tostring(math.random(100000000, 999999999))
	local command = LAUNCHER_CMD .. token .. " omp-bots run --agent " .. a.id .. " --session " .. sid
	local ok, pane = pcall(function()
		return cx.agents:start({ prompt = "/bot-ready", cwd = "~", command = command, how = "tab" })
	end)
	if not ok or not pane then
		tern.kv.set(key, nil)
		cx:toast("error", "Could not open " .. a.name, tostring(pane))
		return
	end
	selected[a.id] = token
	recentLaunch[pane] = { name = a.name, at = os.time(), key = key }
	rescan(cx)
end

local function open(cx, a: AgentCfg, page: string?)
	local action = page or "resume"
	if not (is_local(cx) and can_run_processes() and tern.fs.exists(LAUNCHER_LOCAL)) then
		if not cx:new_block("omp-bots.manager", { action, a.id }, "tab") then
			cx:toast("error", "Cannot reach Bot Manager", "Install or reload omp-bots on the connected host.")
		end
		return
	end
	local key = "resolving:" .. a.id
	if starting(key) then return end
	tern.kv.set(key, os.time())
	local req = { op = "menu", action = { page = action, agent = a.id } }
	tern.process.run({ LAUNCHER_LOCAL, "manager-api" }, { stdin = tern.json.encode(req), timeout_ms = 15000 }, function(res, cx2)
		tern.kv.set(key, nil)
		if not cx2 then return end
		local ok, result = pcall(tern.json.decode, res.stdout)
		local target = ok and result and result.menu and result.menu.launch
		if not target then
			cx2:toast("error", "Cannot open " .. a.name, if ok and result and result.error then result.error else "Refresh Bot Manager and try again.")
			return
		end
		open_session(cx2, a, target.id, if target.running then target.pane or "busy" else "start")
	end)
end

local function switch_project(cx, a: AgentCfg)
	if not is_local(cx) or #a.projects == 0 then
		cx:toast("info", "No projects to choose from here", "Projects are configured on the host in " .. CONFIG_PATH)
		return
	end
	local cur = current_project(cx, a)
	local items = {}
	for _, p in a.projects do
		table.insert(items, { label = p, current = p == cur, icon = "folder" })
	end
	cx:pick({ items = items, placeholder = "Project for " .. a.name, icon = "folder", action = "open" }):next(function(item, err, cx2)
		if item == nil or cx2 == nil then
			return
		end
		local project = item.label
		tern.process.run({ LAUNCHER_LOCAL, "use", project, "--agent", a.id }, { timeout_ms = 5000 }, function(res, cx3)
			if cx3 == nil then
				return
			end
			if res.status ~= 0 then
				cx3:toast("error", "Could not switch project", res.stderr)
				return
			end
			open(cx3, a, nil)
			rescan(cx3)
		end)
	end)
end

local STATUS_TEXT = {
	off = { mark = " ○", tone = "muted", text = "not running" },
	idle = { mark = "", tone = nil, text = "idle" },
	working = { mark = " ●", tone = "accent", text = "working" },
	waiting_input = { mark = " ?", tone = "warn", text = "waiting for you" },
}

for _, a in AGENTS do
	tern.command({
		id = "open-" .. a.id,
		title = "Open " .. a.name,
		icon = "brain",
		keys = a.keys,
		run = function(cx)
			open(cx, a, nil)
		end,
	})
	tern.command({
		id = "new-" .. a.id,
		title = a.name .. ": new conversation",
		icon = "plus",
		run = function(cx)
			open(cx, a, "newNow")
		end,
	})
	tern.command({
		id = "switch-" .. a.id,
		title = a.name .. ": switch project…",
		icon = "folder",
		available = function(cx)
			return #a.projects > 1 and can_run_processes() and is_local(cx)
		end,
		run = function(cx)
			switch_project(cx, a)
		end,
	})

	tern.chrome.widget(a.id, {
		name = a.name,
		description = "Opens " .. a.name .. " and shows whether it is working",
		icon = "brain",
		render = function(_pane)
			local s = state[a.id] or { status = "off", project = nil }
			local look = STATUS_TEXT[s.status] or STATUS_TEXT.off
			local actions = { { id = "open", label = "Open" }, { id = "new", label = "New conversation" } }
			local card = { { label = a.name, text = look.text } }
			if #a.projects > 0 then
				table.insert(card, { label = "Project", text = s.project or "Chosen on the host" })
				if s.project and #a.projects > 1 and can_run_processes() then
					table.insert(actions, { id = "switch", label = "Switch project" })
				end
			end
			table.insert(card, { id = "actions", text = "", actions = actions })
			return {
				text = a.name .. look.mark,
				tone = look.tone,
				command = "plugin.omp-bots.open-" .. a.id,
				card = card,
			}
		end,
	})
end

local function agent_by_id(id: string): AgentCfg?
	for _, a in AGENTS do
		if a.id == id then
			return a
		end
	end
	return nil
end

tern.command({
	id = "manage",
	title = "Manage bots",
	icon = "brain",
	run = function(cx)
		if not cx:new_block("omp-bots.manager", {}, "tab") then
			cx:toast("error", "Bot Manager unavailable", "Install or reload omp-bots on the connected host.")
		end
	end,
})
tern.chrome.widget("bot-manager-panel", {
	name = "Bots",
	description = "Create, edit and open bots on the connected host",
	icon = "brain",
	render = function()
		return { text = "Bots", command = "plugin.omp-bots.manage" }
	end,
})

-- The host block routes the tap to the window that sent it, including iOS.
-- Never use a local project pointer or a packaged catalog for a remote host.
tern.route.link(function(link, cx)
	local id, sid, owner = string.match(link.url, "^omp%-bots://launch/([a-z][a-z0-9%-]*)/([%w][%w%._%-]*)/([%w%-]+)$")
	if not id then return nil end
	local a = { id = id, name = id, projects = {} }
	if is_local(cx) then
		for _, item in load_agents() do
			if item.id == id then a = item; break end
		end
	end
	open_session(cx, a, sid, owner)
	return { handled = true }
end)

tern.on("widget_action", function(ev, cx)
	local id = string.match(ev.widget, "([^/]+)$") or ev.widget
	local a = agent_by_id(id)
	if a == nil then
		return false
	end
	if ev.act == "open" then
		open(cx, a, nil)
	elseif ev.act == "new" then
		open(cx, a, "newNow")
	elseif ev.act == "switch" then
		switch_project(cx, a)
	end
	return true
end)

-- A closed pane can still be listed for a moment, so look again shortly after.
local function rescan_soon()
	tern.timer(1500, function(cx)
		if cx then
			rescan(cx)
		end
	end)
end

tern.on("window_start", function(cx)
	rescan(cx)
end)
tern.on("agent_state", function(_ev, cx)
	rescan(cx)
end)
tern.on("pane_closed", function(_ev, cx)
	rescan(cx)
	rescan_soon()
end)
tern.on("agent_finished", function(ev, cx)
	local launched = recentLaunch[ev.pane]
	if launched then
		recentLaunch[ev.pane] = nil
		tern.kv.set(launched.key, nil)
		if ev.result == "exited" and os.time() - launched.at < LAUNCH_GRACE_S then
			cx:toast("error", launched.name .. " stopped right after starting", "Its pane shows why (for example: already running elsewhere, broker down, project missing).")
		end
	end
	rescan(cx)
	rescan_soon()
end)

-- window_start does not run again after a plugin reload; read the state now.
rescan_soon()
