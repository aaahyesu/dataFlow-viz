import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DataflowVizProvider } from '@dataflow-viz/react';
import { fetchAdapter } from '@dataflow-viz/adapter-fetch';
import { tanstackAdapter } from '@dataflow-viz/adapter-tanstack-query';
import { App } from './App';

const queryClient = new QueryClient();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <DataflowVizProvider
        enabled
        adapters={[fetchAdapter(), tanstackAdapter({ queryClient })]}
      >
        <App />
      </DataflowVizProvider>
    </QueryClientProvider>
  </StrictMode>,
);
