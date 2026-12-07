"""MCP (Model Context Protocol) Manager for Unmute.

This module handles the integration of MCP servers with Unmute,
allowing voice-controlled access to external tools and data sources.
"""
import asyncio
import json
import os
import subprocess
import logging
from pathlib import Path
from typing import Dict, List, Optional, Any, Union
from dataclasses import dataclass, field
from mcp import ClientSession, StdioServerParameters, stdio_client, Tool
from mcp.types import TextContent

logger = logging.getLogger(__name__)


@dataclass
class MCPServerConfig:
    """Configuration for an MCP server."""
    name: str
    command: str
    args: List[str] = field(default_factory=list)
    env: Dict[str, str] = field(default_factory=dict)
    transport: str = "stdio"  # "stdio" or "sse"
    url: Optional[str] = None
    headers: Optional[Dict[str, str]] = None


class MCPManager:
    """Manages MCP server connections and tool executions."""
    
    def __init__(self, config_path: Optional[str] = None):
        """Initialize the MCP Manager.
        
        Args:
            config_path: Path to .mcp.json config file. Defaults to project root.
        """
        self.config_path = config_path or Path.cwd() / ".mcp.json"
        self.local_config_path = Path.cwd() / ".mcp.local.json"
        self.servers: Dict[str, MCPServerConfig] = {}
        self.clients: Dict[str, ClientSession] = {}
        self.available_tools: Dict[str, Tool] = {}
        self.processes: Dict[str, asyncio.subprocess.Process] = {}  # Keep processes running
        self._running = False
        
    async def initialize(self) -> None:
        """Initialize the MCP manager by loading config and starting servers."""
        await self.load_config()
        await self.start_servers()
        self._running = True
        
    async def shutdown(self) -> None:
        """Shutdown all MCP servers and cleanup."""
        self._running = False
        
        # Clean up persistent connections
        for client in self.clients.values():
            await client.close()
        self.clients.clear()
        
        # Clean up running processes
        for name, process in self.processes.items():
            await self._cleanup_process(process)
        self.processes.clear()
        
        self.available_tools.clear()
        
    async def load_config(self) -> None:
        """Load MCP server configuration from .mcp.json and optional .mcp.config.local file."""
        from .config_validator import MCPConfigValidator
        from .exceptions import MCPConfigurationError
        
        config = {}
        
        # Load base configuration
        if os.path.exists(self.config_path):
            try:
                with open(self.config_path, 'r') as f:
                    config = json.load(f)
                logger.info(f"Loaded base config from {self.config_path}")
            except Exception as e:
                logger.error(f"Failed to load base MCP config: {e}")
                return
        else:
            logger.warning(f"MCP config file not found at {self.config_path}")
            
        # Load local overrides if they exist
        if os.path.exists(self.local_config_path):
            try:
                with open(self.local_config_path, 'r') as f:
                    local_config = json.load(f)
                # Deep merge local config into base config
                self._merge_configs(config, local_config)
                logger.info(f"Loaded local config from {self.local_config_path}")
            except Exception as e:
                logger.warning(f"Failed to load local MCP config: {e}")
                
        # Validate configuration
        errors = MCPConfigValidator.validate_config(config)
        if errors:
            for error in errors:
                logger.error(f"Config validation error: {error}")
            # Continue with valid servers only
                
        # Process merged configuration
        mcp_servers = config.get('mcpServers', {})
        for name, server_config in mcp_servers.items():
            # Expand environment variables in config
            command = self._expand_env_vars(server_config.get('command', ''))
            args = [self._expand_env_vars(arg) for arg in server_config.get('args', [])]
            env = {k: self._expand_env_vars(v) for k, v in server_config.get('env', {}).items()}
            
            # Determine transport type
            transport = server_config.get('type', 'stdio')
            url = self._expand_env_vars(server_config.get('url', '')) if 'url' in server_config else None
            headers = {k: self._expand_env_vars(v) for k, v in server_config.get('headers', {}).items()} if 'headers' in server_config else None
            
            self.servers[name] = MCPServerConfig(
                name=name,
                command=command,
                args=args,
                env=env,
                transport=transport,
                url=url,
                headers=headers
            )
                
        logger.info(f"Loaded {len(self.servers)} MCP server configurations")
            
    def _expand_env_vars(self, value: str) -> str:
        """Expand environment variables in string values.
        
        Supports ${VAR} and ${VAR:-default} syntax.
        """
        import re
        
        def replacer(match):
            var_name = match.group(1)
            default_value = match.group(3) if match.group(3) else ''
            return os.environ.get(var_name, default_value)
            
        # Match ${VAR} or ${VAR:-default}
        pattern = r'\$\{([^}:]+)(:-([^}]*))?\}'
        return re.sub(pattern, replacer, value)
        
    async def start_servers(self) -> None:
        """Start all configured MCP servers and discover their tools."""
        logger.info("Starting MCP servers...")
        for name, config in self.servers.items():
            try:
                # For stdio servers, we need to spawn them temporarily to get tool info
                if config.transport == "stdio":
                    await self._discover_stdio_server_tools(name, config)
                else:
                    client = await self._start_server(config)
                    if client:
                        self.clients[name] = client
                        
                        # Get available tools from the server
                        tools_response = await client.list_tools()
                        for tool in tools_response.tools:
                            # Prefix tool name with server name to avoid conflicts
                            prefixed_name = f"{name}.{tool.name}"
                            self.available_tools[prefixed_name] = tool
                            
                        logger.info(f"Started MCP server '{name}' with {len(tools_response.tools)} tools")
                
            except Exception as e:
                logger.error(f"Failed to configure MCP server '{name}': {e}")
                
    async def _discover_stdio_server_tools(self, name: str, config: MCPServerConfig) -> None:
        """Discover tools from a stdio server by spawning it temporarily."""
        logger.info(f"Discovering tools from MCP server '{name}'...")
        
        # Dynamic tool discovery using subprocess approach
        process = None
        stderr_reader = None
        try:
            # Start the MCP server process
            cmd = [config.command] + config.args
            env = {**os.environ, **config.env}
            
            logger.info(f"Starting MCP server '{name}' for discovery: {' '.join(cmd)}")
            logger.debug(f"Environment for '{name}': {config.env}")
            
            process = await asyncio.create_subprocess_exec(
                *cmd,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env=env
            )
            
            # Start reading stderr in the background
            stderr_reader = asyncio.create_task(self._read_stderr(process, name))
            
            # For NPX-based servers, give them time to download/install
            if config.command == "npx":
                logger.info(f"Waiting for NPX to download/install package for '{name}'...")
                await asyncio.sleep(3.0)
            
            # Check if process is still running
            if process.returncode is not None:
                stderr_lines = await stderr_reader
                stderr_msg = '\n'.join(stderr_lines)
                raise Exception(f"Process exited early with code {process.returncode}. Stderr: {stderr_msg}")
            
            try:
                # Send initialize request
                init_request = json.dumps({
                    "jsonrpc": "2.0",
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2024-11-05",
                        "capabilities": {},
                        "clientInfo": {"name": "unmute", "version": "1.0.0"}
                    },
                    "id": 1
                }) + '\n'
                
                process.stdin.write(init_request.encode())
                await process.stdin.drain()
                
                # Read initialization response with better error handling
                try:
                    init_response_line = await asyncio.wait_for(process.stdout.readline(), timeout=20.0)
                except asyncio.TimeoutError:
                    # Check if process is still running
                    if process.returncode is not None:
                        stderr_lines = await stderr_reader
                        stderr_msg = '\n'.join(stderr_lines)
                        raise Exception(f"Process exited with code {process.returncode}. Stderr: {stderr_msg}")
                    raise
                
                logger.debug(f"Raw init response line: {repr(init_response_line)}")
                if not init_response_line:
                    logger.error(f"Empty response from MCP server '{name}'")
                    raise Exception(f"Empty response from MCP server '{name}'")
                
                init_response = json.loads(init_response_line.decode())
                
                if 'error' in init_response:
                    raise Exception(f"Initialization failed: {init_response['error']}")
                
                # Send initialized notification
                init_notification = json.dumps({
                    "jsonrpc": "2.0",
                    "method": "notifications/initialized"
                }) + '\n'
                
                process.stdin.write(init_notification.encode())
                await process.stdin.drain()
                
                # Small delay to let server process the notification
                await asyncio.sleep(0.1)
                
                # Request tool list
                list_tools_request = json.dumps({
                    "jsonrpc": "2.0",
                    "method": "tools/list",
                    "params": {},
                    "id": 2
                }) + '\n'
                
                process.stdin.write(list_tools_request.encode())
                await process.stdin.drain()
                
                # Read tools response
                tools_response_line = await asyncio.wait_for(process.stdout.readline(), timeout=15.0)
                tools_response = json.loads(tools_response_line.decode())
                
                if 'error' in tools_response:
                    raise Exception(f"Failed to list tools: {tools_response['error']}")
                
                # Parse and register tools
                tools = tools_response.get('result', {}).get('tools', [])
                
                # Import Tool class to create tool objects
                from mcp import Tool
                
                for tool_data in tools:
                    tool = Tool(
                        name=tool_data['name'],
                        description=tool_data.get('description', ''),
                        inputSchema=tool_data.get('inputSchema', {})
                    )
                    # Avoid double prefixing if tool name already starts with server name
                    if tool.name.startswith(f"{name}_"):
                        # Replace underscore with dot for consistency
                        prefixed_name = tool.name.replace(f"{name}_", f"{name}.", 1)
                    else:
                        prefixed_name = f"{name}.{tool.name}"
                    self.available_tools[prefixed_name] = tool
                    logger.debug(f"Registered tool: {prefixed_name} - {tool.description}")
                
                logger.info(f"Discovered {len(tools)} tools from MCP server '{name}'")
                
            finally:
                # Cancel stderr reader
                if stderr_reader and not stderr_reader.done():
                    stderr_reader.cancel()
                    
                # Clean up the process
                await self._cleanup_process(process)
                
        except asyncio.TimeoutError:
            logger.error(f"Timeout discovering tools from MCP server '{name}' - server spawn may have failed")
            # Try to get any stderr output
            if stderr_reader and not stderr_reader.done():
                try:
                    stderr_lines = await asyncio.wait_for(stderr_reader, timeout=1.0)
                    if stderr_lines:
                        logger.error(f"Stderr output: {chr(10).join(stderr_lines)}")
                except:
                    pass
            logger.warning(f"MCP server '{name}' will not be available")
        except Exception as e:
            logger.error(f"Failed to discover tools from MCP server '{name}': {e}")
            import traceback
            logger.error(f"Traceback: {traceback.format_exc()}")
            # For now, continue without this server's tools
            logger.warning(f"MCP server '{name}' will not be available")
                
    async def _start_server(self, config: MCPServerConfig) -> ClientSession:
        """Start a single MCP server based on its configuration."""
        if config.transport == "stdio":
            # For now, return None as we'll spawn servers on-demand
            # The stdio_client needs to be used in a context manager
            # which doesn't fit well with our persistent client model
            logger.info(f"MCP server '{config.name}' configured for on-demand spawning")
            return None
                
        elif config.transport == "sse":
            # SSE transport would use HTTP/SSE for communication
            raise NotImplementedError(f"SSE transport not implemented yet for server '{config.name}'")
                
        else:
            raise ValueError(f"Unknown transport type '{config.transport}' for server '{config.name}'")
            
    def get_available_tools(self) -> List[Dict[str, Any]]:
        """Get list of all available tools from all servers.
        
        Returns:
            List of tool descriptions suitable for LLM context.
        """
        tools = []
        for tool_name, tool in self.available_tools.items():
            tools.append({
                "name": tool_name,
                "description": tool.description,
                "input_schema": tool.inputSchema
            })
        return tools
        
    def get_tools_for_openai_api(self) -> List[Dict[str, Any]]:
        """Get tools formatted for OpenAI-compatible API.
        
        Returns:
            List of tools in OpenAI function calling format.
        """
        tools = []
        for tool_name, tool in self.available_tools.items():
            tools.append({
                "type": "function",
                "function": {
                    "name": tool_name,
                    "description": tool.description,
                    "parameters": tool.inputSchema
                }
            })
        return tools
        
    async def execute_tool(self, tool_name: str, arguments: Dict[str, Any]) -> str:
        """Execute a tool and return the result.
        
        Args:
            tool_name: Name of the tool (format: "server.tool")
            arguments: Tool arguments
            
        Returns:
            Tool execution result as string
        """
        from .exceptions import MCPToolNotFoundError, MCPToolExecutionError
        
        if tool_name not in self.available_tools:
            raise MCPToolNotFoundError(tool_name, list(self.available_tools.keys()))
            
        # Extract server name from tool name
        server_name = tool_name.split('.')[0]
        actual_tool_name = '.'.join(tool_name.split('.')[1:])
        
        if server_name not in self.servers:
            from .exceptions import MCPServerError
            raise MCPServerError(server_name, "Server not configured")
            
        config = self.servers[server_name]
        
        # For stdio servers, use persistent process or create new one
        if config.transport == "stdio":
            try:
                # Get or create process for this server
                process = await self._get_or_create_process(server_name, config)
                
                # Send the tool call request
                tool_request = json.dumps({
                    "jsonrpc": "2.0",
                    "method": "tools/call",
                    "params": {
                        "name": actual_tool_name,
                        "arguments": arguments or {}
                    },
                    "id": self._get_next_request_id()
                }) + '\n'
                
                process.stdin.write(tool_request.encode())
                await process.stdin.drain()
                
                # Read tool response
                tool_response_line = await asyncio.wait_for(process.stdout.readline(), timeout=10.0)
                tool_response = json.loads(tool_response_line.decode())
                
                if 'error' in tool_response:
                    error_msg = tool_response['error'].get('message', 'Unknown error')
                    raise Exception(f"Tool '{tool_name}' error: {error_msg}")
                
                # Extract text content
                result = tool_response.get('result', {})
                content = result.get('content', [])
                text_parts = [item.get('text', '') for item in content if item.get('type') == 'text']
                
                return ' '.join(text_parts) if text_parts else "No output from tool"
                        
            except asyncio.TimeoutError:
                # Kill and remove the broken process
                if server_name in self.processes:
                    await self._cleanup_process(self.processes[server_name])
                    del self.processes[server_name]
                raise MCPToolExecutionError(tool_name, "Tool execution timed out")
            except Exception as e:
                logger.error(f"Failed to execute tool '{tool_name}': {e}")
                raise MCPToolExecutionError(tool_name, str(e))
        else:
            # For persistent clients (SSE, etc)
            if server_name not in self.clients:
                raise ValueError(f"Server '{server_name}' not connected")
                
            client = self.clients[server_name]
            result = await client.call_tool(actual_tool_name, arguments)
            
            # Extract text content
            if result.content:
                text_parts = [c.text for c in result.content if isinstance(c, TextContent)]
                return ' '.join(text_parts)
            return "Tool executed successfully with no output"
            
    def get_tools_for_prompt(self) -> str:
        """Get a formatted string of available tools for the LLM prompt.
        
        Returns:
            Simple formatted string listing available MCP tools.
        """
        if not self.available_tools:
            return ""
            
        tools_desc = [
            "You have access to the following MCP tools:",
            ""
        ]
        
        for tool_name, tool in self.available_tools.items():
            # Just provide the tool name and its description from the MCP server
            tools_desc.append(f"- **{tool_name}**: {tool.description}")
            
        # Let the system prompt handle all usage instructions
        return '\n'.join(tools_desc)
        
    async def _get_or_create_process(self, server_name: str, config: MCPServerConfig) -> asyncio.subprocess.Process:
        """Get existing process or create a new one for a server."""
        # Return existing process if available
        if server_name in self.processes:
            process = self.processes[server_name]
            if process.returncode is None:  # Process is still running
                return process
            else:
                # Clean up dead process
                del self.processes[server_name]
        
        # Create new process
        logger.info(f"Starting MCP server '{server_name}'...")
        cmd = [config.command] + config.args
        env = {**os.environ, **config.env}
        
        process = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=env
        )
        
        # Initialize the server
        init_request = json.dumps({
            "jsonrpc": "2.0",
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "unmute", "version": "1.0.0"}
            },
            "id": 1
        }) + '\n'
        
        process.stdin.write(init_request.encode())
        await process.stdin.drain()
        
        # Read initialization response
        init_response_line = await asyncio.wait_for(process.stdout.readline(), timeout=10.0)
        init_response = json.loads(init_response_line.decode())
        
        if 'error' in init_response:
            await self._cleanup_process(process)
            raise Exception(f"Server '{server_name}' initialization failed: {init_response['error']}")
        
        # Send initialized notification
        init_notification = json.dumps({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }) + '\n'
        
        process.stdin.write(init_notification.encode())
        await process.stdin.drain()
        
        # Store the process
        self.processes[server_name] = process
        logger.info(f"MCP server '{server_name}' started and ready")
        
        return process
    
    async def _cleanup_process(self, process: asyncio.subprocess.Process) -> None:
        """Clean up a process gracefully."""
        if process.returncode is None:  # Still running
            try:
                process.stdin.close()
                process.terminate()
                await asyncio.wait_for(process.wait(), timeout=1.0)
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()
            except Exception:
                pass  # Process already dead
    
    def _get_next_request_id(self) -> int:
        """Get next request ID for JSON-RPC."""
        if not hasattr(self, '_request_id'):
            self._request_id = 1
        self._request_id += 1
        return self._request_id
    
    def _merge_configs(self, base: Dict[str, Any], override: Dict[str, Any]) -> None:
        """Deep merge override config into base config."""
        for key, value in override.items():
            if key in base and isinstance(base[key], dict) and isinstance(value, dict):
                self._merge_configs(base[key], value)
            else:
                base[key] = value
    
    async def _read_stderr(self, process: asyncio.subprocess.Process, name: str) -> List[str]:
        """Read stderr from a process in the background."""
        stderr_lines = []
        try:
            while True:
                line = await process.stderr.readline()
                if not line:
                    break
                stderr_lines.append(line.decode().strip())
                logger.debug(f"MCP server '{name}' stderr: {line.decode().strip()}")
        except Exception:
            pass  # Process terminated
        return stderr_lines#--- upstream commit: 
