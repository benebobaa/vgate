/** SearchIndex against the real OpenSearch image, started through the opensearch kind (VGATE_DOCKER_TESTS=1). */
import { opensearch } from '../env/catalog/opensearch.ts';
import { searchDockerCases } from './search-docker-cases.test.ts';

searchDockerCases(opensearch, 'm7msg-os');
