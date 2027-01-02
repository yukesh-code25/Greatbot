
import { buildRequestBody, formatReportContent, sanitizeHttpHeaders, TOOL_TIMEOUT_MS, truncateText, validateUrl } from "../data/server-assets/assets";
import { browserExtractText, browserNavigate, createBrowserSession, performBrowserbaseSearch } from "./browserService.js"
import axios from "axios";
import { savePrivateFile } from "./storageService.js";
import {tool, generateImage} from 'ai'
import { getImageModel } from "../config/aiProvider.js";
import {z} from "zod";


// Run Browser actios in series
function runBrowserTool(ctx, action, fn){
    const run = async ()=> {
        try {
            if(!ctx.browserSessionPromise){
                ctx.browserSessionPromise =  createBrowserSession()
                .then((s)=>{
                    ctx.browserSession = s;
                    return s;
                }).catch((err)=>{
                    ctx.browserSessionPromise = null;
                    throw err;
                })
            }
            const session = await ctx.browserSessionPromise;
            const result = await fn(session)
            await ctx.onBrowserActivity?.({
                action,
                url: result.url,
            })
            return result
        } catch (err) {
            return {error: err.message || 'Browser tool failed'}
        }
    }

    const next = (ctx.browserQueue || Promise.resolve()).then(run,run)
    ctx.browserQueue = next;
}

//Send an HTTP request
async function executeHttpRequest(args, ctx){
    const method = String(args?.method || "GET").toUpperCase();
    if(! ["GET","POST", "PUT","PATCH","DELETE"].includes(method)){
        throw new Error(`Unsupported HTTP method: ${method}`);
    }
    
    //validate URL
    const targetUrl = new URL(validateUrl(args.url));
    if(args.queryParams && typeof args.queryParams === "object"){
        for(const [k,v] of Object.entries(args.queryParams)){
            if(v !== undefined && v !== null){
                targetUrl.searchParams.set(String(k), String(v));
            }
        }
    }

    // Strip senstitve header

    const headers = sanitizeHttpHeaders(args.headers);

    const bodyStr = buildRequestBody(method, args.body, headers);

    // Execute fetch with both tool timout and parent task abort signal
    const controller = new AbortController();
    const timeoutId = setTimeout(()=> controller.abort(), TOOL_TIMEOUT_MS);
    const abortHandler = ()=> controller.abort();
    ctx.signal?.addEventListener('abort', abortHandler, {once: true});

    try {
       const response = await axios({
        method,
        url: targetUrl.toString(),
        headers,
        data: bodyStr,
        maxRedirects:0,
        validateStatus: "text",
        responseType: "text",
        transformResponse: [(d)=> d],
        signal: controller.signal,
       })

       const data = truncateText(response.data, 12000)
       return {
        status: response.status,
        statusText: response.statusText,
        url: targetUrl.toString(),
        data
       }
    } finally {
        clearTimeout(timeoutId);
        ctx.signal?.removeEventListener("abort", abortHandler,)
    }
}

// Save a bot-generated report file to MongoDb
export async function executeGenerateReport({filename, format, content}, ctx) {
    const { rawFormat,textContent} = formatReportContent(filename, format, content);

    const buffer = Buffer.from(textContent,  'utf8');
    const fileRecord = await savePrivateFile({
        userId: ctx.user._id,
        taskId: ctx.taskId || null,
        botId: ctx.bot._id,
        originalName: filename,
        format: rawFormat,
        buffer,
    })

    const fileRef = {
        fileId: fileRecord._id,
        name: fileRecord.originalName,
        format: fileRecord.format,
        size:fileRecord.size,
    }

    ctx.generatedFiles.push(fileRef)
    return fileRef;   
}

// Generate an Image via OpenROuter and save it to MongoDB
async function executeGenerateImage({prompt,filename, aspectRatio},ctx) {
    const {image} = await generateImage({
        model: getImageModel(),
        prompt,
        ...(aspectRatio ? {aspectRatio}: {}),
        abortSignal: ctx.signal,
    })

    const mimeType = image.mediaType || 'image/png';
    const ext = mimeType.split('/')[1]?.replace("jpeg","jpg") || "png";
    const fileRecord = await savePrivateFile({
        userId: ctx.user._id,
        taskId: ctx.taskId || null,
        botId: ctx.bot._id,
        originalName: filename || `image-${Date.now()}.${ext}`,
        format: ext,
        buffer: Buffer.from(image.uint8Array),
        mimeType        
    })

    const fileRef = {
        fileId: fileRecord._id,
        name: fileRecord.originalName,
        format: fileRecord.format,
        size:fileRecord.size,
    }
    
    ctx.generatedFiles.push(fileRef);
    return fileRef;
}

// generate buildBotTools
export function buildBotTools(ctx) {
    const tools = {};
    const enabled = ctx.bot?.enabledTools || {};

    if(enabled.webSearch){
        const curYear = new Date().getFullYear();
        tools.web_search = tool({
            description: `Search the web for up-to-date, real-time information, articles, companies, or facts using Browserbase search. When searching for current or latest information, always target the current year (${curYear}). Return titles, snippets, and source URLs.`,
            inputSchema: z.object({
                query:z.string().describe('The search query.'),
                maxResults: z.number().int().min(1).max(10).default(5).describe("Number of results to return (1-10).")
            }),
            execute: async ({ query, maxResults}) =>{
                return performBrowserbaseSearch({query, maxResults})
            }
        })
    }

    if(enabled.browserAutomation){
        tools.browser_navigate = tool({
            description: "Opena a website URL in Browserbase cloud browser and return its title, readable text content, and discovered links.",
            inputSchema: z.object({url: z.string().describe("FUll http:// or https:// URL to open.")}),
            execute: ({url})=> runBrowserTool(ctx, "navigate", (s)=> browserNavigate(s,url)),
        })

        tools.browser_extract_text = tool ({
            description: "Extract readable text content and links from the currently open browser page.",
            inputSchema: z.object({}),
            execute: ()=> 
                runBrowserTool(ctx, "extract_text", async (s)=>{
                    const res = await browserExtractText(s);
                    return { ...res, collectUrls:(res.links || []).map((l) => l.href)};
                })
        })
    }

    if(enabled.apiRequests){
        tools.http_request = tool({
            description: "Execute an HTTP API request (GET,POST,PUT, PATCH, DELETE) to an external public API.",
            inputSchema: z.object({
                method: z.enum(["GET","POST","PUT","PATCH","DELETE"]).default("GET").describe("HTTP method"),
                url: z.string().describe("Target public http:// ot https:// URL."),
                headers: z.object({}).passthrough().optional().describe("Optional HTTP headers as key-value pairs."),
                queryParams: z.object({}).passthrough().optional().describe("Optional URL query paramters as key-value pairs.")
            }),
            execute: (args)=> executeHttpRequest(args, ctx),
        })
    }

    if(enabled.reportGeneration){
        tools.generate_report = tool({
            description: "Generate an save a downloadable file or report with its original extension ( e.g. .ts, .ts, .py, .csv, .json, .txt, .md, .html) and attach it to the task or chat results.",
            inputSchema: z.object({
                filename: z.string().describe("FIlename wit orignal extension (e.g. auth.ts, script.py, report.csv, data.json, index.html)"),
                format: z.string().optional().describe("File entension or format (e.g. ts,js, py, csv, json, txt, md). Inferred from filename if omitted."),
                content: z.string().describe("Full file content.")
            }),
            execute: async ({ filename, format, content}) => {
                return executeGenerateReport({ filename, format, content},ctx)
            }
        })
    }

    if(enabled.imageGeneration){
        tools.generate_image  = tool({
            description: "Generate an image using OpenRouter multimodel image generation and attach the saved image file to the task or chat results.",
            inputSchema: z.object({
                prompt: z.string().describe("Detailed visual description of the image to generate."),
                filename: z.string().optional().describe("Optional output filename (e.g. hero-banner.png)."),
                aspectRatio: z.enum(["1.1", "16:9", "9:16", "4:3","3:4"]).optional().describe("Optional image aspect ratio.")
            }),

            execute: async ({prompt, filename, aspectRatio})=>{
                return executeGenerateImage({prompt, filename, aspectRatio},ctx)
            }
        })
    }

    return tool;
}