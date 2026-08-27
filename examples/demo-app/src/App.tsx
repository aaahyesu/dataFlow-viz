import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';

type Todo = { id: number; title: string; completed: boolean };

const fetchTodos = async (): Promise<Todo[]> => {
  const response = await fetch('https://jsonplaceholder.typicode.com/todos?_limit=5');
  if (!response.ok) {
    throw new Error('Failed to load todos');
  }
  return response.json();
};

const TodoList = ({ states }: { states: { todos: Todo[]; isLoading: boolean } }) => {
  if (states.isLoading) {
    return <p>Loading…</p>;
  }
  return (
    <ul>
      {states.todos.map((todo) => (
        <li key={todo.id}>
          {todo.completed ? '✓' : '○'} {todo.title}
        </li>
      ))}
    </ul>
  );
};

const TodoPanel = () => {
  const { data = [], isLoading, refetch } = useQuery({
    queryKey: ['todos'],
    queryFn: fetchTodos,
  });
  const states = useMemo(() => ({ todos: data, isLoading }), [data, isLoading]);
  const events = useMemo(() => ({ onRefresh: () => refetch() }), [refetch]);

  return (
    <section style={{ fontFamily: 'system-ui', padding: 24, maxWidth: 480 }}>
      <h1>dataflow-viz demo</h1>
      <p>Open the overlay (bottom-right). Refetch to see fetch + query sources.</p>
      <button type="button" onClick={events.onRefresh}>
        Refetch
      </button>
      <TodoList states={states} />
    </section>
  );
};

export const App = () => {
  const [count, setCount] = useState(0);
  return (
    <div>
      <TodoPanel />
      <button type="button" onClick={() => setCount((value) => value + 1)} style={{ marginLeft: 24 }}>
        local count: {count}
      </button>
    </div>
  );
};
