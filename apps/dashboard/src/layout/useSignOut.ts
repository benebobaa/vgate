import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { setCsrfToken } from '../api/client.ts';
import { api } from '../api/endpoints.ts';

export function useSignOut() {
  const client = useQueryClient();
  const navigate = useNavigate();
  return () => {
    void api
      .logout()
      .catch(() => undefined)
      .finally(() => {
        setCsrfToken(null);
        client.clear();
        void navigate('/login', { replace: true });
      });
  };
}
