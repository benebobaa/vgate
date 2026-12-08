/** SearchIndex against the real Elasticsearch image, started through the elasticsearch kind (VGATE_DOCKER_TESTS=1). */
import { elasticsearch } from '../env/catalog/elasticsearch.ts';
import { searchDockerCases } from './search-docker-cases.test.ts';

searchDockerCases(elasticsearch, 'm7msg-es');
