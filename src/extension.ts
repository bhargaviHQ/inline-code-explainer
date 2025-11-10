import * as vscode from 'vscode';
import OpenAI from 'openai';
import * as dotenv from 'dotenv';
import * as path from 'path'; // We need path for file names

// Load environment variables from .env file, if present
dotenv.config();

/**
 * Represents a single explanation entry, linking the explanation
 * text to a specific range in a specific document.
 */
interface ExplanationEntry {
  documentUri: vscode.Uri;
  range: vscode.Range;
  explanation: string;
}

/**
 * This class provides all our hover explanations.
 * It keeps a list of every explanation we've generated and
 * shows the correct one when the user hovers over a range
 * that we've already explained.
 */
class ExplanationHoverProvider implements vscode.HoverProvider {
  /**
   * We store all explanations in this array.
   */
  private explanations: ExplanationEntry[] = [];

  /**
   * This is the main method VS Code calls when a user hovers.
   */
  provideHover(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): vscode.ProviderResult<vscode.Hover> {
    // Find an explanation where the document URI matches
    // and the hover position is inside the saved range.
    const entry = this.explanations.find(ex =>
      ex.documentUri.toString() === document.uri.toString() &&
      ex.range.contains(position)
    );

    if (entry) {
      // Found one! Show the saved explanation.
      const hoverContent = new vscode.MarkdownString(entry.explanation);
      hoverContent.isTrusted = true; // Allow markdown
      return new vscode.Hover(hoverContent, entry.range);
    }

    // No explanation found for this position
    return null;
  }

  /**
   * Call this to add a new explanation to our provider.
   */
  addEntry(entry: ExplanationEntry) {
    // Add to the list
    this.explanations.push(entry);
  }
}

/**
 * Factory function to create a new OpenAI client based on the
 * current VS Code configuration.
 */
function createClient(): OpenAI {
  const config = vscode.workspace.getConfiguration('inlineCodeExplainer');
  const providerName = config.get<string>('provider') || 'groq';
  
  // Get API key from settings first, then fall back to environment variable
  let apiKey = config.get<string>('apiKey');
  
  if (!apiKey) {
    const envVarName = providerName === 'groq' ? 'GROQ_API_KEY' : 'OPENAI_API_KEY';
    apiKey = process.env[envVarName];
  }

  if (!apiKey) {
    const errorMsg = `Inline Code Explainer: No API key found. Please set 'inlineCodeExplainer.apiKey' in your settings, or set the ${providerName === 'groq' ? 'GROQ_API_KEY' : 'OPENAI_API_KEY'} environment variable.`;
    vscode.window.showErrorMessage(errorMsg);
    throw new Error(errorMsg); // This will be caught by the command handler
  }

  const baseURL = providerName === 'groq' ? 'https://api.groq.com/openai/v1' : undefined;
  const defaultModel = providerName === 'groq' ? 'openai/gpt-oss-20b' : 'gpt-4o-mini';

  // Log provider for debugging
  console.log(`Using ${providerName} with model: ${config.get<string>('model') || defaultModel}`);

  return new OpenAI({
    apiKey,
    baseURL,
  });
}

export function activate(context: vscode.ExtensionContext) {
  console.log('Inline Code Explainer activated!');

  // --- NEW HOVER LOGIC ---
  // Create a single, permanent instance of our HoverProvider
  const hoverProvider = new ExplanationHoverProvider();

  // Register the provider. This is the only one we'll need.
  // We'll add explanations to it dynamically.
  context.subscriptions.push(
    vscode.languages.registerHoverProvider(
      { scheme: 'file' }, // Apply to all files
      hoverProvider
    )
  );
  // --- END NEW HOVER LOGIC ---

  const command = 'inlineCodeExplainer.explain';

  const handler = async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('No active editor found. Open a file and try again.');
      return;
    }

    const selection = editor.selection;
    const selectedText = editor.document.getText(selection).trim();
    if (!selectedText) {
      vscode.window.showInformationMessage('Select some code first! Highlight a function, line, or block.');
      return;
    }

    // --- FIX: REMOVED 2000 CHAR LIMIT ---
    /*
    if (selectedText.length > 2000) {
      vscode.window.showWarningMessage('Selected code is too long. Pick a smaller snippet (under 2000 chars).');
      return;
    }
    */

    const language = editor.document.languageId;
    const config = vscode.workspace.getConfiguration('inlineCodeExplainer');
    const providerName = config.get<string>('provider') || 'groq';
    const model = config.get<string>('model') || (providerName === 'groq' ? 'openai/gpt-oss-20b' : 'gpt-4o-mini');
    
    // --- FIX: INCREASED MAX TOKENS ---
    const maxTokens = config.get<number>('maxTokens') || 1000; // Was 150

    // Show progress notification
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `${providerName.toUpperCase()} is explaining your ${language} code...`,
      cancellable: false
    }, async () => {
      try {
        // Create a new client for this request to get fresh config
        const openaiClient = createClient();

        const response = await openaiClient.chat.completions.create({
          model,
          messages: [
            // --- FIX: UPDATED PROMPT FOR LONGER EXPLANATIONS ---
            {
              role: 'system',
              content: `You are an expert code assistant. Your goal is to explain a ${language} code snippet in simple, beginner-friendly English.
              
**Your rules:**
- **Adjust your length:**
  - If the code is a small snippet, provide a concise 1-2 sentence summary.
  - If the code is a large function or class, provide a more detailed step-by-step explanation.
- **Format:** Always use Markdown.
- **Clarity:** Use bullet points (\`-\`) to break down key steps, logic, inputs, and outputs.
- **Focus:** Explain the code's overall purpose, what it does, and any important logic. Avoid deep technical jargon.`
            },
            // --- END FIX ---
            {
              role: 'user',
              content: `Code: \n\`\`\`${language}\n${selectedText}\n\`\`\``
            }
          ],
          max_tokens: maxTokens,
          temperature: 0.3  // Consistent, helpful tone
        });

        const explanation = response.choices[0]?.message?.content?.trim();

        if (!explanation) {
          throw new Error('Empty response from AI. Try a different snippet or model.');
        }

        // --- UI CHANGE: REMOVE FILE OPENING, ADD TO HOVER PROVIDER ---

        // 1. Create a new log entry
        const entry: ExplanationEntry = {
          documentUri: editor.document.uri,
          range: selection,
          explanation: explanation
          // We don't need a timestamp for this logic
        };

        // 2. Add the entry to our permanent hover provider
        hoverProvider.addEntry(entry);

        // 3. Show a simple success message
        vscode.window.showInformationMessage('Explanation ready! Hover over the selected code.');

        // --- END UI CHANGE ---

      } catch (err: any) {
        console.error('AI Explanation Error:', err);
        let errorMsg = `Failed to explain code: ${err.message}`;

        if (err.status === 401) {
          errorMsg = `Authentication failed. Check your ${providerName.toUpperCase()} API key.`;
        } else if (err.status === 429) {
          errorMsg = `Rate limit hit. Wait a bit or upgrade your ${providerName.toUpperCase()} plan.`;
        } else if (err.status >= 500) {
          errorMsg = `Server error (${providerName.toUpperCase()}). Try again in a moment.`;
        }

        vscode.window.showErrorMessage(errorMsg);
      }
    });
  };

  // --- NEW FEATURE: FILE SUMMARY COMMAND ---

  const summarizeHandler = async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage('No active editor found. Open a file to summarize.');
      return;
    }

    const document = editor.document;
    const fullFileText = document.getText();
    const language = document.languageId;

    if (!fullFileText) {
      vscode.window.showInformationMessage('This file is empty.');
      return;
    }

    // Define the range for the hover: the entire first line
    const summaryRange = document.lineAt(0).range;

    const config = vscode.workspace.getConfiguration('inlineCodeExplainer');
    const providerName = config.get<string>('provider') || 'groq';
    const model = config.get<string>('model') || (providerName === 'groq' ? 'openai/gpt-oss-20b' : 'gpt-4o-mini');
    const maxTokens = 1000; // Give summaries plenty of space

    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `${providerName.toUpperCase()} is summarizing your ${language} file...`,
      cancellable: false
    }, async () => {
      try {
        const openaiClient = createClient();
        const response = await openaiClient.chat.completions.create({
          model,
          messages: [
            {
              role: 'system',
              content: `You are an expert code summarizer. Your goal is to provide a high-level summary of a ${language} file.

**Your rules:**
- **Do NOT explain line by line.**
- **Focus:** Explain the file's overall purpose. What is its main responsibility?
- **Structure:** Use a clear, paragraph summary.
- **Audience:** Write for a developer who is new to this file.`
            },
            {
              role: 'user',
              content: `File: \n\`\`\`${language}\n${fullFileText}\n\`\`\``
            }
          ],
          max_tokens: maxTokens,
          temperature: 0.3
        });

        const explanation = response.choices[0]?.message?.content?.trim();
        if (!explanation) {
          throw new Error('Empty response from AI.');
        }

        // Add this new summary to our existing hover provider
        const entry: ExplanationEntry = {
          documentUri: document.uri,
          range: summaryRange,
          explanation: `**File Summary:**\n\n${explanation}`
        };
        hoverProvider.addEntry(entry);

        vscode.window.showInformationMessage('File summary ready! Hover over the first line of the file.');

      } catch (err: any) {
        // Handle errors just like in the other handler
        console.error('AI Summary Error:', err);
        let errorMsg = `Failed to summarize file: ${err.message}`;
        if (err.status === 401) {
          errorMsg = `Authentication failed. Check your ${providerName.toUpperCase()} API key.`;
        } else if (err.status === 429) {
          errorMsg = `Rate limit hit. Wait a bit or upgrade your ${providerName.toUpperCase()} plan.`;
        }
        vscode.window.showErrorMessage(errorMsg);
      }
    });
  };

  // --- END NEW FEATURE ---


  // Register the command
  const disposable = vscode.commands.registerCommand(command, handler);
  context.subscriptions.push(disposable);

  // --- NEW FEATURE: REGISTER SUMMARY COMMAND ---
  const summarizeDisposable = vscode.commands.registerCommand('inlineCodeExplainer.summarizeFile', summarizeHandler);
  context.subscriptions.push(summarizeDisposable);
  // --- END NEW FEATURE ---


  // Welcome message on activation
  vscode.window.showInformationMessage('Inline Code Explainer: Ready! Select code and run the "Explain Selected Code" command.');
}

export function deactivate() {
  console.log('Inline Code Explainer deactivated.');
}